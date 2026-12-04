import { DurableObject } from 'cloudflare:workers';
import {
  getTableAccess,
  getAuthEnrichHandler,
  resolveDatabaseTables,
  type AuthContext,
  type FlareBaseConfig,
  type TableRules,
} from '@flarebase/shared';
import { verifyAccessToken } from '../lib/jwt.js';
import { parseConfig as getGlobalConfig } from '../lib/runtime-config.js';
import { parseFlatLiveChannel, type FlatLiveChange } from '../lib/database-live-emitter.js';
import { resolveDbLiveAuthTimeoutMs } from '../lib/database-live-config.js';
import { ensureServerStartup } from '../lib/runtime-startup.js';
import {
  AuthSessionAuthorityUnavailableError,
  isAuthSessionActive,
} from '../lib/auth-session-authority.js';

interface DOEnv {
  JWT_USER_SECRET?: string;
  DB?: unknown;
  FLAREBASE_CONFIG?: unknown;
}

export type DatabaseLiveFilterCondition = [
  string,
  '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'contains' | 'contains-any' | 'not in',
  unknown,
];
type FilterCondition = DatabaseLiveFilterCondition;
type FilterOperator = FilterCondition[1];

interface WSMeta {
  authenticated: boolean;
  userId?: string;
  sessionId?: string;
  authContext?: AuthContext;
  connectionId: string;
  subscribedChannels: string[];
  channelFilters: Map<string, FilterCondition[]>;
  channelOrFilters: Map<string, FilterCondition[]>;
  sdkVersion?: string;
  supportsBatch: boolean;
}

// JSON-safe projection of WSMeta persisted on the socket so it survives DO
// hibernation (Maps become entry arrays).
interface PersistedWSMeta {
  authenticated: boolean;
  userId?: string;
  sessionId?: string;
  authContext?: AuthContext;
  connectionId: string;
  subscribedChannels: string[];
  channelFilters: [string, FilterCondition[]][];
  channelOrFilters: [string, FilterCondition[]][];
  sdkVersion?: string;
  supportsBatch: boolean;
}

type HibernatingWebSocket = WebSocket & {
  serializeAttachment?: (value: unknown) => void;
  deserializeAttachment?: () => unknown;
};

function serializeWSMeta(meta: WSMeta): PersistedWSMeta {
  return {
    authenticated: meta.authenticated,
    userId: meta.userId,
    sessionId: meta.sessionId,
    authContext: meta.authContext,
    connectionId: meta.connectionId,
    subscribedChannels: meta.subscribedChannels,
    channelFilters: Array.from(meta.channelFilters.entries()),
    channelOrFilters: Array.from(meta.channelOrFilters.entries()),
    sdkVersion: meta.sdkVersion,
    supportsBatch: meta.supportsBatch,
  };
}

function deserializeWSMeta(value: unknown): WSMeta | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<PersistedWSMeta>;
  if (typeof v.connectionId !== 'string') return null;
  // Old attachments have no primary-table authorization context.
  if (v.authenticated && (!isRecord(v.authContext) || v.authContext.id !== v.userId)) return null;
  return {
    authenticated: !!v.authenticated,
    userId: v.userId,
    sessionId: v.sessionId,
    authContext: v.authContext,
    connectionId: v.connectionId,
    subscribedChannels: Array.isArray(v.subscribedChannels) ? v.subscribedChannels : [],
    channelFilters: new Map(Array.isArray(v.channelFilters) ? v.channelFilters : []),
    channelOrFilters: new Map(Array.isArray(v.channelOrFilters) ? v.channelOrFilters : []),
    sdkVersion: v.sdkVersion,
    supportsBatch: !!v.supportsBatch,
  };
}

const MAX_FILTER_CONDITIONS = 5;
const MAX_CONCURRENT_LIVE_FANOUT = 16;
const RECENT_DELIVERY_TTL_MS = 60_000;
const MAX_RECENT_DELIVERIES = 2048;
const VALID_FILTER_OPERATORS = new Set<FilterOperator>([
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'in',
  'contains',
  'contains-any',
  'not in',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFilterCondition(input: unknown): FilterCondition | null {
  if (Array.isArray(input)) {
    if (input.length !== 3) return null;
    const [field, op, value] = input;
    if (typeof field !== 'string' || typeof op !== 'string' || !VALID_FILTER_OPERATORS.has(op as FilterOperator)) {
      return null;
    }
    return [field, op as FilterOperator, value];
  }

  if (!isRecord(input)) return null;

  const field = input.field;
  const op = input.op;
  if (typeof field !== 'string' || typeof op !== 'string' || !VALID_FILTER_OPERATORS.has(op as FilterOperator)) {
    return null;
  }
  return [field, op as FilterOperator, input.value];
}

export function normalizeDatabaseLiveFilterPayload(
  input: unknown,
  label: string,
): { ok: true; value: FilterCondition[] | null | undefined } | { ok: false; message: string } {
  if (input === undefined) {
    return { ok: true, value: undefined };
  }

  if (input === null) {
    return { ok: true, value: null };
  }

  if (Array.isArray(input)) {
    if (input.length > MAX_FILTER_CONDITIONS) {
      return {
        ok: false,
        message: `${label} must be an array with at most ${MAX_FILTER_CONDITIONS} conditions`,
      };
    }
    const normalized = input.map(normalizeFilterCondition);
    if (normalized.some((condition) => condition === null)) {
      return {
        ok: false,
        message: `${label} must contain [field, op, value] tuples or { field, op, value } objects`,
      };
    }
    return { ok: true, value: normalized as FilterCondition[] };
  }

  if (isRecord(input)) {
    const singleCondition = normalizeFilterCondition(input);
    if (singleCondition) {
      return { ok: true, value: [singleCondition] };
    }

    const entries = Object.entries(input);
    if (entries.length > MAX_FILTER_CONDITIONS) {
      return {
        ok: false,
        message: `${label} must define at most ${MAX_FILTER_CONDITIONS} equality conditions`,
      };
    }
    return {
      ok: true,
      value: entries.map(([field, value]) => [field, '==', value] as FilterCondition),
    };
  }

  return {
    ok: false,
    message: `${label} must be an array, a filter object, or an equality map`,
  };
}

export class DatabaseLiveDO extends DurableObject<DOEnv> {
  private config: FlareBaseConfig;
  private filterRecoveryNeeded = true;
  private filterRecoveryInFlight: Promise<void> | null = null;
  private pendingAuth = new Map<string, ReturnType<typeof setTimeout>>();
  // A single database transaction can fan out into table and document events
  // at the same time. All of those deliveries must verify the same session,
  // but issuing one DB query per event amplifies a slow local persistence
  // layer and can build a seconds-long delivery backlog. Share only checks
  // that are currently in flight; once a check settles, the next delivery
  // reads the authoritative session row again, preserving prompt revocation.
  private sessionAuthorityInFlight = new Map<string, Promise<boolean>>();
  private metaCache = new Map<WebSocket, WSMeta>();
  private authUpgradeRequests = new WeakMap<WebSocket, { url: string; headers: [string, string][] }>();
  private recentDeliveryIds = new Map<string, number>();
  private runtimeReadyPromise: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: DOEnv) {
    super(ctx, env);
    this.config = getGlobalConfig(env);
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureRuntimeReady();
    const url = new URL(request.url);

    if (url.pathname === '/internal/primary-publish' && request.method === 'POST') {
      return this.handlePrimaryPublication(request);
    }

    if (url.pathname === '/internal/stats' && request.method === 'GET') {
      return this.handleStats();
    }

    if (url.pathname === '/primary/websocket' && request.method === 'GET') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 400 });
      }
      return this.handleWebSocketUpgrade(request);
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  private handleWebSocketUpgrade(request: Request): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const connectionId = crypto.randomUUID();
    const meta: WSMeta = {
      authenticated: false,
      connectionId,
      subscribedChannels: [],
      channelFilters: new Map(),
      channelOrFilters: new Map(),
      supportsBatch: false,
    };

    this.ctx.acceptWebSocket(server, [connectionId]);
    this.metaCache.set(server, meta);
    if (getAuthEnrichHandler(getGlobalConfig(this.env))) {
      // Request headers stay in memory only, not in a hibernation attachment.
      const url = new URL(request.url);
      url.pathname = '/api/db/subscribe';
      const headers: [string, string][] = [];
      request.headers.forEach((value, name) => { headers.push([name, value]); });
      this.authUpgradeRequests.set(server, { url: url.href, headers });
    }

    const authTimeoutMs = resolveDbLiveAuthTimeoutMs(this.config);
    const timer = setTimeout(() => {
      const currentMeta = this.getWSMeta(server);
      if (currentMeta && !currentMeta.authenticated) {
        try {
          server.send(JSON.stringify({
            type: 'error',
            code: 'AUTH_TIMEOUT',
            message: `Authentication required within ${authTimeoutMs}ms`,
          }));
        } catch {
          // Socket may already be closed.
        }
        try {
          server.close(4001, 'Authentication timeout');
        } catch {
          // Ignore redundant close attempts.
        }
      }
      this.pendingAuth.delete(connectionId);
    }, authTimeoutMs);
    this.pendingAuth.set(connectionId, timer);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ensureRuntimeReady();
    if (typeof message !== 'string') return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(message);
    } catch {
      ws.send(JSON.stringify({ type: 'error', code: 'INVALID_JSON', message: 'Invalid JSON' }));
      return;
    }

    const meta = this.getWSMeta(ws);
    if (!meta) return;

    if (msg.type === 'auth') {
      await this.handleAuth(ws, meta, msg.token as string, msg.sdkVersion as string | undefined);
      return;
    }

    if (!meta.authenticated) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'NOT_AUTHENTICATED',
        message: 'Send auth message first',
      }));
      return;
    }

    if (!(await this.ensureLiveSessionAuthority(ws, meta))) {
      return;
    }

    await this.recoverFiltersIfNeeded(meta.connectionId);

    switch (msg.type) {
      case 'subscribe':
        await this.handleSubscribe(
          ws,
          meta,
          msg.channel as string,
          msg.filters as FilterCondition[] | undefined,
          msg.orFilters as FilterCondition[] | undefined,
        );
        break;
      case 'unsubscribe':
        this.handleUnsubscribe(ws, meta, msg.channel as string);
        break;
      case 'update_filters':
        this.handleUpdateFilters(
          ws,
          meta,
          msg.channel as string,
          msg.filters as FilterCondition[] | null,
          msg.orFilters as FilterCondition[] | null,
        );
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      default:
        ws.send(JSON.stringify({ type: 'error', code: 'UNKNOWN_TYPE', message: `Unknown message type: ${msg.type}` }));
    }
  }

  webSocketClose(ws: WebSocket, code?: number, reason?: string): void {
    // Older Workerd compatibility dates require the server to reply to a Close frame.
    if (code !== undefined && ws.readyState === WebSocket.CLOSING) {
      if (code === 1005 || code === 1006) ws.close();
      else ws.close(code, reason);
    }
    const meta = this.getWSMeta(ws);
    if (!meta) return;

    const timer = this.pendingAuth.get(meta.connectionId);
    if (timer) {
      clearTimeout(timer);
      this.pendingAuth.delete(meta.connectionId);
    }

    this.metaCache.delete(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }

  private async handleAuth(
    ws: WebSocket,
    meta: WSMeta,
    token: string,
    sdkVersion?: string,
  ): Promise<void> {
    const isReAuth = meta.authenticated;

    if (!token) {
      ws.send(JSON.stringify({ type: 'error', code: 'AUTH_FAILED', message: 'Token required' }));
      ws.close(4002, 'Authentication failed');
      return;
    }

    const secret = this.env.JWT_USER_SECRET;
    if (!secret) {
      ws.send(JSON.stringify({ type: 'error', code: 'SERVER_ERROR', message: 'JWT secret not configured' }));
      ws.close(4003, 'Server configuration error');
      return;
    }

    try {
      const verified = await verifyAccessToken(token, secret);
      const sessionId = typeof verified.sid === 'string' ? verified.sid : undefined;
      if (!sessionId) {
        throw new Error('Database Live requires a session-bound access token.');
      }
      const active = await isAuthSessionActive(
        this.env as unknown as Record<string, unknown>,
        verified.sub,
        sessionId,
      );
      if (!active) {
        throw new Error('Authentication session was revoked or expired.');
      }
      const authContext: AuthContext = {
        id: verified.sub,
        sessionId,
        role: typeof verified.role === 'string' ? verified.role : 'user',
        email: typeof verified.email === 'string' ? verified.email : undefined,
        isAnonymous: verified.isAnonymous === true,
        custom: isRecord(verified.custom) ? verified.custom : undefined,
        meta: {},
      };
      const enrich = getAuthEnrichHandler(getGlobalConfig(this.env));
      if (enrich) {
        const upgrade = this.authUpgradeRequests.get(ws);
        if (!upgrade) throw new Error('Reconnect to refresh request-scoped Live authorization.');
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          authContext.meta = await Promise.race([
            Promise.resolve(enrich(authContext, new Request(upgrade.url, { headers: upgrade.headers }))),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error('Live auth enrichment timed out.')), 50);
            }),
          ]);
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      }
      meta.authenticated = true;
      meta.userId = verified.sub;
      meta.sessionId = sessionId;
      meta.authContext = authContext;
      if (sdkVersion) {
        meta.sdkVersion = sdkVersion;
        meta.supportsBatch = true;
      }
      this.setWSMeta(ws, meta);

      const timer = this.pendingAuth.get(meta.connectionId);
      if (timer) {
        clearTimeout(timer);
        this.pendingAuth.delete(meta.connectionId);
      }

      if (isReAuth) {
        const revokedChannels: string[] = [];
        for (const channel of [...meta.subscribedChannels]) {
          const allowed = await this.evaluateChannelAccess(channel, meta);
          if (!allowed) {
            meta.subscribedChannels = meta.subscribedChannels.filter((value) => value !== channel);
            meta.channelFilters.delete(channel);
            meta.channelOrFilters.delete(channel);
            revokedChannels.push(channel);
          }
        }
        this.setWSMeta(ws, meta);
        ws.send(JSON.stringify({
          type: 'auth_refreshed',
          userId: verified.sub,
          revokedChannels,
        }));
        return;
      }

      ws.send(JSON.stringify({
        type: 'auth_success',
        userId: verified.sub,
      }));
    } catch (error) {
      if (error instanceof AuthSessionAuthorityUnavailableError) {
        this.sendRawUnchecked(ws, JSON.stringify({
          type: 'error',
          code: 'AUTH_AUTHORITY_UNAVAILABLE',
          message: 'Authentication session validation is temporarily unavailable.',
        }));
        return;
      }
      if (isReAuth) {
        ws.send(JSON.stringify({
          type: 'error',
          code: 'AUTH_REFRESH_FAILED',
          message: 'Token refresh failed — existing auth preserved',
        }));
        return;
      }

      ws.send(JSON.stringify({ type: 'error', code: 'AUTH_FAILED', message: 'Invalid or expired token' }));
      ws.close(4002, 'Authentication failed');
    }
  }

  private async handleSubscribe(
    ws: WebSocket,
    meta: WSMeta,
    channel: string,
    filters?: unknown,
    orFilters?: unknown,
  ): Promise<void> {
    if (typeof channel !== 'string' || !channel) {
      ws.send(JSON.stringify({ type: 'error', code: 'INVALID_CHANNEL', message: 'Channel name required' }));
      return;
    }

    const target = parseFlatLiveChannel(channel);
    if (!target) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'INVALID_CHANNEL',
        message: `Database live only supports DB channels: ${channel}`,
      }));
      return;
    }

    const normalizedFilters = normalizeDatabaseLiveFilterPayload(filters, 'Filters');
    if (!normalizedFilters.ok) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'INVALID_FILTERS',
        message: normalizedFilters.message,
      }));
      return;
    }

    const normalizedOrFilters = normalizeDatabaseLiveFilterPayload(orFilters, 'OR filters');
    if (!normalizedOrFilters.ok) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'INVALID_FILTERS',
        message: normalizedOrFilters.message,
      }));
      return;
    }

    if (target.kind !== 'records' && (normalizedFilters.value?.length || normalizedOrFilters.value?.length)) {
      ws.send(JSON.stringify({ type: 'error', code: 'INVALID_FILTERS', message: 'Filters require a table channel.' }));
      return;
    }

    if (!(await this.evaluateChannelAccess(channel, meta))) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'CHANNEL_ACCESS_DENIED',
        message: `Access denied to channel: ${channel}`,
      }));
      return;
    }

    if (!meta.subscribedChannels.includes(channel)) {
      meta.subscribedChannels.push(channel);
    }

    if (normalizedFilters.value && normalizedFilters.value.length > 0) {
      meta.channelFilters.set(channel, normalizedFilters.value);
    } else {
      meta.channelFilters.delete(channel);
    }

    if (normalizedOrFilters.value && normalizedOrFilters.value.length > 0) {
      meta.channelOrFilters.set(channel, normalizedOrFilters.value);
    } else {
      meta.channelOrFilters.delete(channel);
    }

    this.setWSMeta(ws, meta);
    ws.send(JSON.stringify({
      type: 'subscribed',
      channel,
      serverFilter: meta.channelFilters.has(channel) || meta.channelOrFilters.has(channel),
    }));
  }

  private async handlePrimaryPublication(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid Live publication' }, { status: 400 });
    }
    if (!isRecord(body) || !isRecord(body.message) || typeof body.topic !== 'string'
      || typeof body.deliveryId !== 'string' || !body.deliveryId) {
      return Response.json({ error: 'Invalid Live publication' }, { status: 400 });
    }
    const target = parseFlatLiveChannel(body.topic);
    const topic = body.topic;
    const message = body.message;
    if (!target) return Response.json({ error: 'Invalid Live topic' }, { status: 400 });

    if (target.kind !== 'records') {
      if (message.type !== 'broadcast' || typeof message.event !== 'string' || !message.event) {
        return Response.json({ error: 'Invalid custom-channel publication' }, { status: 400 });
      }
      if (this.isDuplicateDelivery(body.deliveryId)) return Response.json({ ok: true, duplicate: true });
      const payload = JSON.stringify({ type: 'broadcast_event', channel: topic, event: message.event, payload: message.payload });
      await this.forEachSocketBounded(this.ctx.getWebSockets(), async (ws) => {
        const meta = this.getWSMeta(ws);
        if (!meta?.authenticated || !meta.subscribedChannels.includes(topic)) return;
        if (await this.ensureLiveSessionAuthority(ws, meta)) this.sendIfOpen(ws, payload);
      });
      return Response.json({ ok: true });
    }

    const config = getGlobalConfig(this.env);
    const tables = resolveDatabaseTables(config);
    if (target.docId || !Object.hasOwn(tables, target.table)) {
      return Response.json({ error: 'Invalid business table topic' }, { status: 400 });
    }
    if (message.type !== 'changes' || !Array.isArray(message.changes)
      || !message.changes.length || message.changes.length > 100) {
      return Response.json({ error: 'Invalid row-change publication' }, { status: 400 });
    }
    type Change = FlatLiveChange & { timestamp: string };
    const changes: Change[] = [];
    for (const change of message.changes as unknown[]) {
      if (!isRecord(change) || (change.type !== 'added' && change.type !== 'modified' && change.type !== 'removed')
        || typeof change.docId !== 'string' || !change.docId || change.docId.includes(':')
        || !isRecord(change.data) || change.data.id !== change.docId || typeof change.timestamp !== 'string') {
        return Response.json({ error: 'Invalid row change' }, { status: 400 });
      }
      if (change.before !== undefined && (!isRecord(change.before) || change.before.id !== change.docId)) {
        return Response.json({ error: 'Invalid prior row' }, { status: 400 });
      }
      changes.push({ type: change.type, docId: change.docId, data: change.data, timestamp: change.timestamp,
        ...(isRecord(change.before) ? { before: change.before } : {}) });
    }
    if (this.isDuplicateDelivery(body.deliveryId)) return Response.json({ ok: true, duplicate: true });
    const rule = getTableAccess(tables[target.table])?.read;
    const docTopics = new Map(changes.map(change => [change.docId, `${topic}:${change.docId}`]));
    await this.forEachSocketBounded(this.ctx.getWebSockets(), async (ws) => {
      const meta = this.getWSMeta(ws);
      if (!meta?.authenticated) return;
      const subscribed = new Set(meta.subscribedChannels);
      const tableSub = subscribed.has(topic);
      if (!tableSub && !changes.some(change => subscribed.has(docTopics.get(change.docId)!))) return;
      if (!(await this.ensureLiveSessionAuthority(ws, meta))) return;

      type Delivery = Pick<Change, 'docId' | 'timestamp' | 'type'> & { data: Change['data'] | null };
      const tableChanges: Delivery[] = [];
      const send = (channel: string, change: Delivery) => this.sendIfOpen(ws, JSON.stringify({
        type: 'db_change', channel, changeType: change.type, table: target.table,
        docId: change.docId, data: change.data, timestamp: change.timestamp,
      }));
      for (const { type, docId, data, before, timestamp } of changes) {
        const docTopic = docTopics.get(docId)!;
        if (!tableSub && !subscribed.has(docTopic)) continue;
        const mayRead = (row: Record<string, unknown>) =>
          this.evaluatePrimaryRow(rule, config.release === true, meta.authContext, row);
        if (!(await mayRead(data))) continue;
        let beforeReadable: Promise<boolean> | undefined;
        const delivery = async (channel: string): Promise<Delivery | null> => {
          const filters = meta.channelFilters.get(channel) ?? [];
          const or = meta.channelOrFilters.get(channel) ?? [];
          const matches = (row: Record<string, unknown>) => evaluateDatabaseLiveFilters(row, filters, or);
          if (matches(data)) {
            // A newly authorized reader must not learn whether a previously
            // unreadable row matched the filter from the event type.
            const entered = type === 'modified' && before && (filters.length > 0 || or.length > 0)
              && (!matches(before) || !await (beforeReadable ??= mayRead(before)));
            return { type: entered ? 'added' : type, docId, data, timestamp };
          }
          if (type === 'modified' && before && matches(before) && await (beforeReadable ??= mayRead(before))) {
            return { type: 'removed', docId, data: null, timestamp };
          }
          return null;
        };
        if (subscribed.has(docTopic)) {
          const change = await delivery(docTopic);
          if (change) send(docTopic, change);
        }
        if (tableSub) {
          const change = await delivery(topic);
          if (change) tableChanges.push(change);
        }
      }
      if (!tableChanges.length) return;
      if (message.batch === true && meta.supportsBatch) {
        this.sendIfOpen(ws, JSON.stringify({
          type: 'batch_changes', channel: topic, total: tableChanges.length,
          changes: tableChanges.map(({ type, ...change }) => ({ ...change, event: type })),
        }));
      } else {
        for (const change of tableChanges) send(topic, change);
      }
    });
    return Response.json({ ok: true });
  }

  private sendIfOpen(ws: WebSocket, message: string): void {
    try {
      ws.send(message);
    } catch {
      // Socket may be closing.
    }
  }

  private async evaluatePrimaryRow(rule: TableRules['read'], release: boolean, auth: AuthContext | undefined, row: Record<string, unknown>): Promise<boolean> {
    if (!auth) return false;
    if (rule === undefined) return !release;
    if (typeof rule !== 'function') return rule === true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const allowed = rule(structuredClone(auth), structuredClone(row));
      if (typeof allowed === 'boolean') return allowed;
      return (await Promise.race([
        allowed,
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 500); }),
      ])) === true;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private handleUnsubscribe(ws: WebSocket, meta: WSMeta, channel: string): void {
    meta.subscribedChannels = meta.subscribedChannels.filter((value) => value !== channel);
    meta.channelFilters.delete(channel);
    meta.channelOrFilters.delete(channel);
    this.setWSMeta(ws, meta);
    ws.send(JSON.stringify({ type: 'unsubscribed', channel }));
  }

  private handleUpdateFilters(
    ws: WebSocket,
    meta: WSMeta,
    channel: string,
    filters: unknown,
    orFilters?: unknown,
  ): void {
    if (!channel || !meta.subscribedChannels.includes(channel)) {
      ws.send(JSON.stringify({ type: 'error', code: 'NOT_SUBSCRIBED', message: `Not subscribed to channel: ${channel}` }));
      return;
    }

    if (filters === null) {
      meta.channelFilters.delete(channel);
    } else if (filters !== undefined) {
      const normalizedFilters = normalizeDatabaseLiveFilterPayload(filters, 'Filters');
      if (!normalizedFilters.ok || normalizedFilters.value === null) {
        ws.send(JSON.stringify({
          type: 'error',
          code: 'INVALID_FILTERS',
          message: normalizedFilters.ok ? 'Filters update must not be null.' : normalizedFilters.message,
        }));
        return;
      }
      const nextFilters = normalizedFilters.value ?? [];
      if (nextFilters.length > 0) {
        meta.channelFilters.set(channel, nextFilters);
      } else {
        meta.channelFilters.delete(channel);
      }
    }

    if (orFilters === null) {
      meta.channelOrFilters.delete(channel);
    } else if (orFilters !== undefined) {
      const normalizedOrFilters = normalizeDatabaseLiveFilterPayload(orFilters, 'OR filters');
      if (!normalizedOrFilters.ok || normalizedOrFilters.value === null) {
        ws.send(JSON.stringify({
          type: 'error',
          code: 'INVALID_FILTERS',
          message: normalizedOrFilters.ok ? 'OR filters update must not be null.' : normalizedOrFilters.message,
        }));
        return;
      }
      const nextOrFilters = normalizedOrFilters.value ?? [];
      if (nextOrFilters.length > 0) {
        meta.channelOrFilters.set(channel, nextOrFilters);
      } else {
        meta.channelOrFilters.delete(channel);
      }
    }

    this.setWSMeta(ws, meta);
    ws.send(JSON.stringify({
      type: 'filters_updated',
      channel,
      serverFilter: meta.channelFilters.has(channel) || meta.channelOrFilters.has(channel),
    }));
  }

  private handleStats(): Response {
    const sockets = this.ctx.getWebSockets();
    const channelMap = new Map<string, number>();
    let authenticated = 0;

    for (const ws of sockets) {
      const meta = this.getWSMeta(ws);
      if (!meta) continue;
      if (meta.authenticated) authenticated++;
      for (const channel of meta.subscribedChannels) {
        channelMap.set(channel, (channelMap.get(channel) ?? 0) + 1);
      }
    }

    const channelDetails = Array.from(channelMap.entries())
      .map(([channel, subscribers]) => ({ channel, subscribers }))
      .sort((a, b) => b.subscribers - a.subscribers);

    return Response.json({
      subsystem: 'database-live',
      activeConnections: sockets.length,
      authenticatedConnections: authenticated,
      channels: channelMap.size,
      channelDetails,
    });
  }

  private async broadcastToAuthenticated(
    msg: Record<string, unknown>,
    alreadyAuthorizedConnectionId?: string,
  ): Promise<void> {
    const payload = JSON.stringify(msg);
    await this.forEachSocketBounded(this.ctx.getWebSockets(), async (ws) => {
      const meta = this.getWSMeta(ws);
      if (!meta?.authenticated) return;
      if (
        meta.connectionId !== alreadyAuthorizedConnectionId
        && !(await this.ensureLiveSessionAuthority(ws, meta))
      ) return;
      try {
        ws.send(payload);
      } catch {
        // Socket may be closing.
      }
    });
  }

  private async recoverFiltersIfNeeded(alreadyAuthorizedConnectionId: string): Promise<void> {
    if (!this.filterRecoveryNeeded) return;

    let recovery = this.filterRecoveryInFlight;
    if (!recovery) {
      recovery = this.broadcastToAuthenticated(
        { type: 'FILTER_RESYNC' },
        alreadyAuthorizedConnectionId,
      ).then(() => {
        this.filterRecoveryNeeded = false;
      });
      this.filterRecoveryInFlight = recovery;
    }

    try {
      await recovery;
    } finally {
      if (this.filterRecoveryInFlight === recovery) {
        this.filterRecoveryInFlight = null;
      }
    }
  }

  private async forEachSocketBounded(
    sockets: WebSocket[],
    callback: (ws: WebSocket) => Promise<void>,
  ): Promise<void> {
    let nextIndex = 0;
    const workerCount = Math.min(MAX_CONCURRENT_LIVE_FANOUT, sockets.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextIndex < sockets.length) {
        const ws = sockets[nextIndex];
        nextIndex += 1;
        await callback(ws);
      }
    }));
  }

  private async ensureLiveSessionAuthority(ws: WebSocket, meta: WSMeta): Promise<boolean> {
    if (!meta.sessionId || !meta.userId) {
      this.revokeLiveSession(ws, meta, 'Authentication session metadata is missing.');
      return false;
    }

    try {
      const authorityKey = JSON.stringify([meta.userId, meta.sessionId]);
      let authorityCheck = this.sessionAuthorityInFlight.get(authorityKey);
      if (!authorityCheck) {
        authorityCheck = isAuthSessionActive(
          this.env as unknown as Record<string, unknown>,
          meta.userId,
          meta.sessionId,
        );
        this.sessionAuthorityInFlight.set(authorityKey, authorityCheck);
        const trackedCheck = authorityCheck;
        trackedCheck.then(
          () => {
            if (this.sessionAuthorityInFlight.get(authorityKey) === trackedCheck) {
              this.sessionAuthorityInFlight.delete(authorityKey);
            }
          },
          () => {
            if (this.sessionAuthorityInFlight.get(authorityKey) === trackedCheck) {
              this.sessionAuthorityInFlight.delete(authorityKey);
            }
          },
        );
      }
      const active = await authorityCheck;
      if (active) return true;

      this.revokeLiveSession(ws, meta, 'Authentication session was revoked. Reconnect required.');
      return false;
    } catch (error) {
      if (error instanceof AuthSessionAuthorityUnavailableError) {
        this.sendRawUnchecked(ws, JSON.stringify({
          type: 'error',
          code: 'AUTH_AUTHORITY_UNAVAILABLE',
          message: 'Authentication session validation is temporarily unavailable.',
        }));
        return false;
      }
      throw error;
    }
  }

  private revokeLiveSession(ws: WebSocket, meta: WSMeta, message: string): void {
    meta.authenticated = false;
    this.setWSMeta(ws, meta);
    this.sendRawUnchecked(ws, JSON.stringify({
      type: 'error',
      code: 'SESSION_REVOKED',
      message,
    }));
    try {
      ws.close(4002, 'Authentication session revoked');
    } catch {
      // Socket may already be closing.
    }
  }

  private sendRawUnchecked(ws: WebSocket, payload: string): void {
    try {
      ws.send(payload);
    } catch {
      // Socket may already be closing.
    }
  }

  private getWSMeta(ws: WebSocket): WSMeta | null {
    const cached = this.metaCache.get(ws);
    if (cached) return cached;

    // After the DO hibernates and wakes, the in-memory cache is empty. Restore
    // the persisted attachment first so a still-open socket keeps its
    // authenticated state and subscriptions — otherwise it would be rebuilt as
    // unauthenticated with no channels and its events would be silently dropped.
    try {
      const restored = deserializeWSMeta((ws as HibernatingWebSocket).deserializeAttachment?.());
      if (restored) {
        this.metaCache.set(ws, restored);
        return restored;
      }
    } catch {
      // Fall through to a tags-based default.
    }

    try {
      const tags = this.ctx.getTags(ws);
      if (tags.length === 0) return null;
      const connectionId = tags[0];
      const meta: WSMeta = {
        authenticated: false,
        connectionId,
        subscribedChannels: [],
        channelFilters: new Map(),
        channelOrFilters: new Map(),
        supportsBatch: false,
      };
      this.metaCache.set(ws, meta);
      return meta;
    } catch {
      return null;
    }
  }

  private setWSMeta(ws: WebSocket, meta: WSMeta): void {
    this.metaCache.set(ws, meta);
    // Persist to the socket so the meta survives hibernation (see getWSMeta).
    try {
      (ws as HibernatingWebSocket).serializeAttachment?.(serializeWSMeta(meta));
    } catch {
      // serializeAttachment is unavailable outside the hibernation API; the
      // in-memory cache remains authoritative in that case.
    }
  }

  private isDuplicateDelivery(deliveryId?: string): boolean {
    if (!deliveryId) return false;

    const now = Date.now();
    this.pruneRecentDeliveries(now);
    if (this.recentDeliveryIds.has(deliveryId)) {
      return true;
    }

    this.recentDeliveryIds.set(deliveryId, now);
    while (this.recentDeliveryIds.size > MAX_RECENT_DELIVERIES) {
      const oldest = this.recentDeliveryIds.keys().next().value;
      if (!oldest) break;
      this.recentDeliveryIds.delete(oldest);
    }

    return false;
  }

  private pruneRecentDeliveries(now: number): void {
    for (const [deliveryId, seenAt] of this.recentDeliveryIds) {
      if (now - seenAt <= RECENT_DELIVERY_TTL_MS) {
        break;
      }
      this.recentDeliveryIds.delete(deliveryId);
    }
  }

  private async evaluateChannelAccess(channel: string, meta: WSMeta): Promise<boolean> {
    if (!meta.authenticated || !meta.userId) return false;
    const target = parseFlatLiveChannel(channel);
    if (!target) return false;
    if (target.kind !== 'records') return true;
    const config = getGlobalConfig(this.env);
    const tables = resolveDatabaseTables(config);
    if (!Object.hasOwn(tables, target.table)) return false;
    const rule = getTableAccess(tables[target.table])?.read;
    // A table subscription does not authorize any particular row.
    return rule === true || typeof rule === 'function' || (rule === undefined && config.release !== true);
  }

  private async ensureRuntimeReady(): Promise<void> {
    if (!this.runtimeReadyPromise) {
      this.runtimeReadyPromise = (async () => {
        await ensureServerStartup();
        this.config = getGlobalConfig(this.env);
      })();
    }

    await this.runtimeReadyPromise;
  }
}

export function evaluateDatabaseLiveFilters(
  data: Record<string, unknown>,
  filters: readonly unknown[],
  orFilters?: readonly unknown[],
): boolean {
  const normalizedFilters = filters
    .map(normalizeFilterCondition)
    .filter((condition): condition is FilterCondition => condition !== null);
  if (normalizedFilters.length !== filters.length) return false;

  const andPass = normalizedFilters.every(([field, op, value]) => {
    const fieldValue = data[field];
    switch (op) {
      case '==':
        return fieldValue === value;
      case '!=':
        return fieldValue !== value;
      case '<':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue < value;
      case '<=':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue <= value;
      case '>':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue > value;
      case '>=':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue >= value;
      case 'in':
        return Array.isArray(value) && value.includes(fieldValue);
      case 'contains':
        if (typeof fieldValue === 'string') return fieldValue.includes(String(value));
        return Array.isArray(fieldValue) && fieldValue.includes(value);
      case 'contains-any':
        return Array.isArray(fieldValue) && Array.isArray(value)
          ? value.some((entry) => fieldValue.includes(entry))
          : false;
      case 'not in':
        return Array.isArray(value) ? !value.includes(fieldValue) : true;
      default:
        return false;
    }
  });

  if (!andPass) return false;
  if (!orFilters || orFilters.length === 0) return true;

  const normalizedOrFilters = orFilters
    .map(normalizeFilterCondition)
    .filter((condition): condition is FilterCondition => condition !== null);
  if (normalizedOrFilters.length !== orFilters.length) return false;

  return normalizedOrFilters.some(([field, op, value]) => {
    const fieldValue = data[field];
    switch (op) {
      case '==':
        return fieldValue === value;
      case '!=':
        return fieldValue !== value;
      case '<':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue < value;
      case '<=':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue <= value;
      case '>':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue > value;
      case '>=':
        return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue >= value;
      case 'in':
        return Array.isArray(value) && value.includes(fieldValue);
      case 'contains':
        if (typeof fieldValue === 'string') return fieldValue.includes(String(value));
        return Array.isArray(fieldValue) && fieldValue.includes(value);
      case 'contains-any':
        return Array.isArray(fieldValue) && Array.isArray(value)
          ? value.some((entry) => fieldValue.includes(entry))
          : false;
      case 'not in':
        return Array.isArray(value) ? !value.includes(fieldValue) : true;
      default:
        return false;
    }
  });
}
