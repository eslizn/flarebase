import type { TokenManager, TokenUser } from './token-manager.js';
import { LiveFilterConnections, createSubscription } from '@flarebase/core';
import type { IDatabaseLiveSubscriber, Subscription as CoreSubscription } from '@flarebase/core';
import { FlareBaseError } from '@flarebase/core';
import { refreshAccessToken } from './auth-refresh.js';

export type ChangeType = 'added' | 'modified' | 'removed';
export type FilterTuple = [string, string, unknown];
export type ErrorHandler = (error: { code: string; message: string }) => void;

interface DbChange<T = Record<string, unknown>> {
  changeType: ChangeType;
  table: string;
  docId: string;
  data: T | null;
  timestamp: string;
}

interface InternalSubscription {
  channel: string;
  handler: (change: DbChange) => void;
  filters?: Record<string, unknown>;
  serverFilters?: FilterTuple[];
  serverOrFilters?: FilterTuple[];
}

export interface DatabaseLiveOptions {
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
  reconnectBaseDelay?: number;
}

export class DatabaseLiveClient implements IDatabaseLiveSubscriber {
  private readonly filterConnections = new LiveFilterConnections<DatabaseLiveClient>();
  private ws: WebSocket | null = null;
  private connectingPromise: Promise<void> | null = null;
  private abortConnecting: ((error: unknown) => void) | null = null;
  private lastAuthToken: string | null = null;
  private subscriptions = new Map<string, InternalSubscription[]>();
  private connectedChannels = new Set<string>();
  private channelFilters = new Map<string, FilterTuple[]>();
  private channelOrFilters = new Map<string, FilterTuple[]>();
  private errorHandlers: ErrorHandler[] = [];
  private reconnectAttempts = 0;
  private connected = false;
  private authenticated = false;
  private waitingForAuth = false;
  private authRecoveryPromise: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubAuthState: (() => void) | null = null;

  private options: Required<DatabaseLiveOptions>;

  constructor(
    private baseUrl: string,
    private tokenManager: TokenManager,
    options?: DatabaseLiveOptions,
  ) {
    this.options = {
      autoReconnect: options?.autoReconnect ?? true,
      maxReconnectAttempts: options?.maxReconnectAttempts ?? 10,
      reconnectBaseDelay: options?.reconnectBaseDelay ?? 1000,
    };

    this.unsubAuthState = this.tokenManager.onAuthStateChange((user) => {
      this.handleAuthStateChange(user);
    });
  }

  onSnapshot<T>(
    channel: string,
    callback: (change: DbChange<T>) => void,
    clientFilters?: unknown,
    serverFilters?: unknown,
    serverOrFilters?: unknown,
  ): CoreSubscription {
    return this.filterConnections.subscribe(channel, serverFilters, serverOrFilters, this, () => {
      const sibling = new DatabaseLiveClient(this.baseUrl, this.tokenManager, this.options);
      sibling.onError(error => { for (const handler of this.errorHandlers) handler(error); });
      return sibling;
    }, connection => connection.subscribeOnSocket(channel, callback, clientFilters, serverFilters, serverOrFilters));
  }

  private subscribeOnSocket<T>(
    channel: string,
    callback: (change: DbChange<T>) => void,
    clientFilters?: unknown,
    serverFilters?: unknown,
    serverOrFilters?: unknown,
  ): CoreSubscription {
    const sub: InternalSubscription = {
      channel,
      handler: callback as (change: DbChange) => void,
      filters: clientFilters as Record<string, unknown> | undefined,
      serverFilters: serverFilters as FilterTuple[] | undefined,
      serverOrFilters: serverOrFilters as FilterTuple[] | undefined,
    };

    if (!this.subscriptions.has(channel)) {
      this.subscriptions.set(channel, []);
    }
    this.subscriptions.get(channel)!.push(sub);

    if (sub.serverFilters?.length) this.channelFilters.set(channel, sub.serverFilters);
    if (sub.serverOrFilters?.length) this.channelOrFilters.set(channel, sub.serverOrFilters);

    this.connect(channel).catch(() => {
      // Errors surface through the normal auth/socket flow.
    });

    return createSubscription(() => {
      const subs = this.subscriptions.get(channel);
      if (!subs || !subs.includes(sub)) return;
      const idx = subs.indexOf(sub);
      if (idx >= 0) subs.splice(idx, 1);
      if (subs.length === 0) {
        this.subscriptions.delete(channel);
        this.channelFilters.delete(channel);
        this.channelOrFilters.delete(channel);
        this.sendUnsubscribe(channel);
      }
    });
  }

  onError(handler: ErrorHandler): CoreSubscription {
    this.errorHandlers.push(handler);
    return createSubscription(() => {
      const idx = this.errorHandlers.indexOf(handler);
      if (idx >= 0) this.errorHandlers.splice(idx, 1);
    });
  }

  async connect(channel: string): Promise<void> {
    this.connectedChannels.add(channel);

    if (this.ws && this.connected) {
      this.sendSubscribe(channel);
      return;
    }

    if (!this.hasAuthContext()) {
      this.waitingForAuth = true;
      return;
    }

    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    const connection = this.establishConnection(channel).finally(() => {
      if (this.connectingPromise === connection) {
        this.connectingPromise = null;
      }
    });
    this.connectingPromise = connection;
    return connection;
  }

  reconnect(): void {
    for (const sibling of this.filterConnections.siblings(this)) sibling.reconnect();
    if (this.connected || this.connectedChannels.size === 0) return;
    const firstChannel = this.connectedChannels.values().next().value as string | undefined;
    if (!firstChannel) return;
    this.reconnectAttempts = 0;
    this.options.autoReconnect = true;
    this.connect(firstChannel).catch(() => {
      // Normal socket lifecycle will surface errors.
    });
  }

  disconnect(): void {
    for (const sibling of this.filterConnections.siblings(this)) sibling.disconnect();
    this.filterConnections.clear();
    this.options.autoReconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    const abort = this.abortConnecting;
    this.abortConnecting = null;
    this.connectingPromise = null;
    abort?.(new FlareBaseError(499, 'Client disconnect'));
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(1000, 'Client disconnect');
      } catch {
        // Ignore close failures.
      }
    }
    this.connected = false;
    this.authenticated = false;
    this.lastAuthToken = null;
    this.connectedChannels.clear();
    this.subscriptions.clear();
    this.channelFilters.clear();
    this.channelOrFilters.clear();
    this.errorHandlers = [];
    this.unsubAuthState?.();
    this.unsubAuthState = null;
  }

  private async establishConnection(channel: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.buildWsUrl(channel));
      this.ws = ws;
      let settled = false;
      const clearAbort = () => {
        if (this.abortConnecting === rejectOnce) {
          this.abortConnecting = null;
        }
      };
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearAbort();
        reject(error);
      };
      this.abortConnecting = rejectOnce;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.startHeartbeat();
        this.authenticate()
          .then(() => {
            if (this.ws !== ws) {
              rejectOnce(new FlareBaseError(499, 'Database live WebSocket closed during authentication.'));
              return;
            }
            this.reconnectAttempts = 0;
            this.waitingForAuth = false;
            if (!settled) {
              settled = true;
              clearAbort();
              resolve();
            }
          })
          .catch((error) => {
            if (this.ws === ws) {
              this.handleAuthenticationFailure(error);
            }
            rejectOnce(error);
            if (
              !this.waitingForAuth
              && this.options.autoReconnect
              && this.connectedChannels.size > 0
              && this.reconnectAttempts < this.options.maxReconnectAttempts
            ) {
              this.scheduleReconnect(channel);
            }
          });
      };

      ws.onmessage = (event: MessageEvent) => {
        if (this.ws !== ws) return;
        this.handleMessage(event.data as string);
      };

      ws.onclose = (event: CloseEvent) => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.authenticated = false;
        this.ws = null;
        this.stopHeartbeat();
        if (event?.code === 4006 && this.lastAuthToken) {
          this.tokenManager.invalidateAccessToken(this.lastAuthToken);
        }
        if (!this.hasAuthContext() && this.connectedChannels.size > 0) {
          this.waitingForAuth = true;
        }
        rejectOnce(new FlareBaseError(499, 'Database live WebSocket closed before authentication completed.'));

        if (
          this.options.autoReconnect
          && !this.waitingForAuth
          && this.reconnectAttempts < this.options.maxReconnectAttempts
        ) {
          this.scheduleReconnect(channel);
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        rejectOnce(
          new FlareBaseError(
            500,
            'Database live WebSocket connection failed. Check that the FlareBase server is running and that database-live is enabled for this URL.',
          ),
        );
      };
    });
  }

  private async authenticate(): Promise<void> {
    const ws = this.ws;
    if (!ws) {
      throw new FlareBaseError(499, 'Database live WebSocket is not open.');
    }

    const token = await this.tokenManager.getAccessToken((refreshToken) =>
      refreshAccessToken(
        this.baseUrl,
        refreshToken,
        this.tokenManager.refreshTokenTransport,
      ),
    );
    if (!token) {
      throw new FlareBaseError(
        401,
        'Database live subscriptions require a signed-in session. Sign in before opening live subscriptions.',
      );
    }
    if (this.ws !== ws) {
      throw new FlareBaseError(499, 'Database live WebSocket changed before authentication.');
    }

    return new Promise<void>((resolve, reject) => {
      if (!this.ws || this.ws !== ws) {
        reject(new FlareBaseError(499, 'Database live WebSocket closed before authentication.'));
        return;
      }

      let settled = false;
      const originalOnMessage = ws.onmessage;
      const originalOnClose = ws.onclose;
      const messageQueue: MessageEvent[] = [];

      const cleanup = () => {
        clearTimeout(timeout);
        if (ws.onmessage === authOnMessage) {
          ws.onmessage = originalOnMessage ?? null;
        }
        if (ws.onclose === authOnClose) {
          ws.onclose = originalOnClose ?? null;
        }
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new FlareBaseError(
            408,
            'Database live authentication timed out. Check the server auth response and WebSocket connectivity.',
          ),
        );
      }, 10000);

      const authOnClose = (event: CloseEvent) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new FlareBaseError(499, 'Database live WebSocket closed during authentication.'));
        }
        originalOnClose?.call(ws, event);
      };

      const authOnMessage = (event: MessageEvent) => {
        if (this.ws !== ws) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new FlareBaseError(499, 'Database live WebSocket closed during authentication.'));
          }
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data as string) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'auth_success' || msg.type === 'auth_refreshed') {
          if (settled) return;
          settled = true;
          cleanup();
          this.authenticated = true;

          if (msg.type === 'auth_refreshed') {
            const revoked = (msg.revokedChannels as string[] | undefined) ?? [];
            for (const channel of revoked) {
              this.subscriptions.delete(channel);
              this.channelFilters.delete(channel);
              this.channelOrFilters.delete(channel);
              this.connectedChannels.delete(channel);
            }
          }

          this.resubscribeAll();
          resolve();

          // Replay queued non-auth messages
          for (const queued of messageQueue) {
            if (this.ws === ws && ws.onmessage) {
              ws.onmessage(queued);
            }
          }
          return;
        }

        if (msg.type === 'error') {
          if (settled) return;
          settled = true;
          cleanup();
          this.tokenManager.invalidateAccessToken(token);
          reject(new FlareBaseError(401, msg.message as string));
          return;
        }

        // Queue non-auth messages for replay after auth completes
        messageQueue.push(event);
      };

      ws.onclose = authOnClose;
      ws.onmessage = authOnMessage;
      this.lastAuthToken = token;
      this.sendRaw({ type: 'auth', token, sdkVersion: '1.0.0' });
    });
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    const type = msg.type as string;

    if (type === 'db_change') {
      const change: DbChange = {
        changeType: msg.changeType as ChangeType,
        table: msg.table as string,
        docId: msg.docId as string,
        data: msg.data as Record<string, unknown> | null,
        timestamp: msg.timestamp as string,
      };

      const messageChannel = typeof msg.channel === 'string' ? msg.channel : undefined;
      for (const [channel, subs] of this.subscriptions.entries()) {
        if (!matchesDatabaseLiveChannel(channel, change, messageChannel)) continue;
        for (const sub of subs) {
          if (sub.filters && change.data && !matchesClientFilter(change.data, sub.filters)) continue;
          sub.handler(change);
        }
      }
      return;
    }

    if (type === 'batch_changes') {
      const changes = msg.changes as Array<{
        event: string;
        docId: string;
        data: Record<string, unknown> | null;
        timestamp: string;
      }>;
      if (!Array.isArray(changes)) return;

      for (const entry of changes) {
        const change: DbChange = {
          changeType: entry.event as ChangeType,
          table: (msg.table as string | undefined) ?? '',
          docId: entry.docId,
          data: entry.data,
          timestamp: entry.timestamp,
        };

        const messageChannel = typeof msg.channel === 'string' ? msg.channel : undefined;
        for (const [channel, subs] of this.subscriptions.entries()) {
          if (!matchesDatabaseLiveChannel(channel, change, messageChannel)) continue;
          for (const sub of subs) {
            if (sub.filters && change.data && !matchesClientFilter(change.data, sub.filters)) continue;
            sub.handler(change);
          }
        }
      }
      return;
    }

    if (type === 'FILTER_RESYNC') {
      this.resyncFilters();
      return;
    }

    if (type === 'auth_refreshed') {
      const revoked = (msg.revokedChannels as string[] | undefined) ?? [];
      for (const channel of revoked) {
        this.subscriptions.delete(channel);
        this.channelFilters.delete(channel);
        this.channelOrFilters.delete(channel);
        this.connectedChannels.delete(channel);
      }
      return;
    }

    if (type === 'error') {
      if ((msg.code as string | undefined) === 'NOT_AUTHENTICATED' && this.hasAuthContext()) {
        this.recoverAuthentication();
        return;
      }

      for (const handler of this.errorHandlers) {
        handler({ code: msg.code as string, message: msg.message as string });
      }
    }
  }

  private sendSubscribe(channel: string): void {
    if (!this.authenticated) return;
    const filters = this.channelFilters.get(channel);
    const orFilters = this.channelOrFilters.get(channel);
    const msg: Record<string, unknown> = { type: 'subscribe', channel };
    if (filters && filters.length > 0) msg.filters = filters;
    if (orFilters && orFilters.length > 0) msg.orFilters = orFilters;
    this.sendRaw(msg);
  }

  private sendUnsubscribe(channel: string): void {
    this.connectedChannels.delete(channel);
    if (this.authenticated) {
      this.sendRaw({ type: 'unsubscribe', channel });
    }
  }

  private resubscribeAll(): void {
    for (const channel of this.connectedChannels) {
      this.sendSubscribe(channel);
    }
  }

  private refreshAuth(): void {
    const token = this.tokenManager.currentAccessToken;
    if (!token || !this.ws || !this.connected) return;
    this.lastAuthToken = token;
    this.sendRaw({ type: 'auth', token, sdkVersion: '1.0.0' });
  }

  private handleAuthStateChange(user: TokenUser | null): void {
    if (user) {
      if (this.ws && this.connected && this.authenticated) {
        this.refreshAuth();
        return;
      }

      this.waitingForAuth = false;
      if (this.connectedChannels.size > 0 && (!this.ws || !this.connected)) {
        const firstChannel = this.connectedChannels.values().next().value as string | undefined;
        if (firstChannel) {
          this.reconnectAttempts = 0;
          this.connect(firstChannel).catch(() => {
            // Connection errors are surfaced through the normal socket lifecycle.
          });
        }
      }
      return;
    }

    this.waitingForAuth = this.connectedChannels.size > 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const abort = this.abortConnecting;
    this.abortConnecting = null;
    this.connectingPromise = null;
    abort?.(new FlareBaseError(401, 'Signed out'));
    this.lastAuthToken = null;
    if (this.ws) {
      const socket = this.ws;
      this.stopHeartbeat();
      this.ws = null;
      this.connected = false;
      this.authenticated = false;
      try {
        socket.close(1000, 'Signed out');
      } catch {
        // Ignore close failures.
      }
      return;
    }

    this.connected = false;
    this.authenticated = false;
  }

  private handleAuthenticationFailure(error: unknown): void {
    const authError =
      error instanceof FlareBaseError
        ? error
        : new FlareBaseError(500, 'Database live authentication failed.');

    this.waitingForAuth = authError.code === 401
      && this.connectedChannels.size > 0
      && !this.hasAuthContext();
    this.stopHeartbeat();
    this.connected = false;
    this.authenticated = false;
    this.connectingPromise = null;
    this.abortConnecting = null;

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(4001, authError.message);
      } catch {
        // Ignore close failures.
      }
    }
  }

  private resyncFilters(): void {
    for (const channel of new Set([...this.channelFilters.keys(), ...this.channelOrFilters.keys()])) {
      const filters = this.channelFilters.get(channel) ?? [];
      const orFilters = this.channelOrFilters.get(channel) ?? [];
      if (filters.length > 0 || orFilters.length > 0) {
        const msg: Record<string, unknown> = { type: 'subscribe', channel };
        if (filters.length > 0) msg.filters = filters;
        if (orFilters.length > 0) msg.orFilters = orFilters;
        this.sendRaw(msg);
      }
    }
  }

  private scheduleReconnect(channel: string): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const baseDelay = this.options.reconnectBaseDelay * Math.pow(2, this.reconnectAttempts);
    const jitter = Math.random() * baseDelay * 0.25;
    const delay = baseDelay + jitter;
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      const next = this.connectedChannels.has(channel) ? channel : this.connectedChannels.values().next().value;
      if (!this.options.autoReconnect || !next) return;
      this.connect(next).catch(() => {
        // Retried through normal socket lifecycle.
      });
    }, Math.min(delay, 30000));
  }

  private buildWsUrl(channel: string): string {
    const wsUrl = this.baseUrl.replace(/\/$/, '').replace(/^http/, 'ws');
    return `${wsUrl}/api/db/subscribe?channel=${encodeURIComponent(channel)}`;
  }

  private sendRaw(msg: Record<string, unknown>): void {
    if (this.ws && this.connected) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private hasAuthContext(): boolean {
    return Boolean(this.tokenManager.getCurrentUser() || this.tokenManager.hasRefreshSession());
  }

  private recoverAuthentication(): void {
    if (this.authRecoveryPromise || !this.ws || !this.connected || !this.hasAuthContext()) {
      return;
    }

    this.authenticated = false;
    this.waitingForAuth = true;
    this.tokenManager.invalidateAccessToken(
      this.lastAuthToken ?? this.tokenManager.currentAccessToken ?? undefined,
    );
    this.authRecoveryPromise = this.authenticate()
      .then(() => {
        this.waitingForAuth = false;
      })
      .catch((error) => {
        this.handleAuthenticationFailure(error);
        for (const handler of this.errorHandlers) {
          handler({
            code: 'NOT_AUTHENTICATED',
            message: 'Database live authentication was lost and recovery failed.',
          });
        }
        if (
          !this.waitingForAuth
          && this.options.autoReconnect
          && this.connectedChannels.size > 0
          && this.reconnectAttempts < this.options.maxReconnectAttempts
        ) {
          const firstChannel = this.connectedChannels.values().next().value as string | undefined;
          if (firstChannel) this.scheduleReconnect(firstChannel);
        }
      })
      .finally(() => {
        this.authRecoveryPromise = null;
      });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.connected) {
        this.sendRaw({ type: 'ping' });
      }
    }, 30000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

}

function matchesClientFilter(data: Record<string, unknown>, filters: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(filters)) {
    if (data[key] !== expected) return false;
  }
  return true;
}

function matchesDatabaseLiveChannel(channel: string, change: DbChange, messageChannel?: string): boolean {
  if (messageChannel) return channel === messageChannel;
  if (!channel.startsWith('dblive:')) return false;
  const rest = channel.slice('dblive:'.length);
  const sepIdx = rest.indexOf(':');
  const table = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
  const docId = sepIdx === -1 ? undefined : rest.slice(sepIdx + 1);
  if (!table || table.startsWith('$') || table !== change.table) return false;
  if (docId !== undefined && docId.length === 0) return false;
  return docId === undefined || docId === change.docId;
}
