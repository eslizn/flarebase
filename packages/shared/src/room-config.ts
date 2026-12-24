import type { AuthContext, FlareBaseConfig } from "./config-types.js";
import type {
  AdminAuthContext,
  D1DatabaseLike,
  FunctionActorProxy,
  FunctionKvProxy,
  FunctionSqlProxy,
} from "./functions-config.js";

// ─── Room Config v2 ───

/** Info about the player who triggered the action / lifecycle event. */
export interface RoomSender {
  userId: string;
  connectionId: string;
  role?: string;
  auth?: AuthContext;
}

interface RoomTableQuery<T> {
  doc(id: string): {
    get(): Promise<T>;
    update(data: Partial<T>): Promise<T>;
    delete(): Promise<void>;
  };
  getOne(id: string): Promise<T>;
  getList(): Promise<{
    items: T[];
    total: number | null;
    page: number | null;
    perPage: number | null;
    cursor: string | null;
    hasMore: boolean | null;
  }>;
  where(field: string, operator: string, value: unknown): RoomTableQuery<T>;
  orderBy(field: string, direction?: 'asc' | 'desc'): RoomTableQuery<T>;
  limit(size: number): RoomTableQuery<T>;
  after(cursor: string): RoomTableQuery<T>;
  search(query: string): RoomTableQuery<T>;
  count(): Promise<number>;
  insert(data: Partial<T>): Promise<T>;
  update(id: string, data: Partial<T>): Promise<T>;
  delete(id: string): Promise<void>;
}

/** Primary database table available to trusted Room hooks and access callbacks. */
export interface RoomTableProxy<T = Record<string, unknown>> extends RoomTableQuery<T> {
  searchRelated(input: unknown): Promise<unknown>;
}

/** Admin context injected into Room handlers (ctx parameter). */
export interface RoomHandlerContext {
  admin: {
    table<T = Record<string, unknown>>(name: string): RoomTableProxy<T>;
    readonly d1: D1DatabaseLike;
    readonly sql: FunctionSqlProxy;
    readonly auth: AdminAuthContext;
    kv(namespace: string): FunctionKvProxy;
    actor(name: string): FunctionActorProxy;
    push: {
      send(userId: string, payload: { title?: string; body: string }): Promise<void>;
      sendMany(userIds: string[], payload: { title?: string; body: string }): Promise<void>;
    };
    broadcast(channel: string, event: string, data?: unknown): Promise<void>;
  };
}

/** Public member descriptor used by canonical room hooks. */
export interface RoomMemberInfo {
  memberId: string;
  userId: string;
  connectionId?: string;
  connectionCount?: number;
  role?: string;
}

export type RoomRuntimeTarget = 'rooms';

export interface RoomRuntimeConfig {
  /** Target runtime. */
  target?: RoomRuntimeTarget;
}

/**
 * Server-side Room API available inside handlers (room parameter).
 * All state mutations are server-only — clients can only read + subscribe + send().
 */
export interface RoomServerAPI {
  /** Room instance ID within this project. */
  roomId: string;
  /** Current shared state (visible to all clients). */
  getSharedState(): Record<string, unknown>;
  /** Mutate shared state via updater function. Delta auto-broadcast to all clients. */
  setSharedState(updater: (state: Record<string, unknown>) => Record<string, unknown>): void;

  /** Get a specific player's state by userId. */
  player(userId: string): Record<string, unknown>;
  /** Get all players: [userId, state][] */
  players(): Array<[string, Record<string, unknown>]>;
  /** Mutate a player's state. Delta unicast to that player only. */
  setPlayerState(
    userId: string,
    updater: (state: Record<string, unknown>) => Record<string, unknown>,
  ): void;

  /** Current server-only state (never sent to clients). */
  getServerState(): Record<string, unknown>;
  /** Mutate server-only state. No broadcast. */
  setServerState(updater: (state: Record<string, unknown>) => Record<string, unknown>): void;

  /** Broadcast a one-off message to all connected clients. options.exclude: userIds to skip. */
  sendMessage(type: string, data?: unknown, options?: { exclude?: string[] }): void;
  /** Send a one-off message to a specific user only (all their connections). */
  sendMessageTo(userId: string, type: string, data?: unknown): void;
  /** Forcefully disconnect a player. Triggers onLeave with reason='kicked'. */
  kick(userId: string): void;
  /** Immediately persist all 3 state areas to DO Storage. Use after critical state changes. */
  saveState(): Promise<void>;

  /** Schedule a named timer. Calls onTimer[name] after ms milliseconds. */
  setTimer(name: string, ms: number, data?: unknown): void;
  /** Cancel a named timer. No-op if timer doesn't exist. */
  clearTimer(name: string): void;

  /** Set developer-defined metadata (queryable via HTTP without joining). */
  setMetadata(data: Record<string, unknown>): void;
  /** Get current room metadata. */
  getMetadata(): Record<string, unknown>;
}

/** One room type, shared by all room IDs in the project. */
export interface RoomConfig {
  /** Reconnect grace period in ms. 0 = immediate onLeave on disconnect. Default: 30000 */
  reconnectTimeout?: number;
  /** Rate limits per second for room WebSocket traffic. Omitted scopes fall back to `actions`. */
  rateLimit?: {
    actions: number;
    signals?: number;
    admin?: number;
  };
  /** Maximum concurrent players. Default: 100 */
  maxPlayers?: number;
  /** Maximum state size in bytes (shared + all player states combined). Default: 1MB */
  maxStateSize?: number;
  /** How often to persist all 3 state areas to DO Storage (ms). Default: 60000 (1 minute). */
  stateSaveInterval?: number;
  /** Time after last save before persisted state is auto-deleted (ms). Default: 86400000 (24 hours). Acts as safety net for orphaned storage. */
  stateTTL?: number;
  /** Public room operation escape hatch for release mode. Default: false. */
  public?:
    | boolean
    | {
        metadata?: boolean;
        join?: boolean;
        action?: boolean;
      };
  /** Preferred access config for room operations. */
  access?: RoomAccess;
  /** Parallel runtime selection policy for room-sticky rollout. */
  runtime?: RoomRuntimeConfig;
  /** Canonical authoritative state config used by the unified Room runtime. */
  state?: RoomStateConfig;
  /** Canonical extension hooks used by the unified Room runtime. */
  hooks?: RoomHooks;
  /** Preferred handler groups. */
  handlers?: RoomHandlers;
}

export interface RoomAccess {
  metadata?: (
    auth: AuthContext | null,
    roomId: string,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  join?: (
    auth: AuthContext | null,
    roomId: string,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  action?: (
    auth: AuthContext | null,
    roomId: string,
    actionType: string,
    payload: unknown,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  signal?: (
    auth: AuthContext | null,
    roomId: string,
    event: string,
    payload: unknown,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  admin?: (
    auth: AuthContext | null,
    roomId: string,
    operation: string,
    payload: unknown,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
}

export type RoomCreateHandler = (
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
) => Promise<void> | void;

export type RoomJoinHandler = (
  sender: RoomSender,
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
) => Promise<void> | void;

export type RoomLeaveHandler = (
  sender: RoomSender,
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
  reason: 'leave' | 'disconnect' | 'kicked',
) => Promise<void> | void;

export type RoomDestroyHandler = (
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
) => Promise<void> | void;

export type RoomActionHandlers = Record<
  string,
  (
    action: unknown,
    room: RoomServerAPI,
    sender: RoomSender,
    ctx: RoomHandlerContext,
  ) => Promise<unknown> | unknown
>;

export type RoomTimerHandlers = Record<
  string,
  (room: RoomServerAPI, ctx: RoomHandlerContext, data?: unknown) => Promise<void> | void
>;

export interface RoomLifecycleHandlers {
  onCreate?: RoomCreateHandler;
  onJoin?: RoomJoinHandler;
  onLeave?: RoomLeaveHandler;
  onDestroy?: RoomDestroyHandler;
}

export interface RoomStateConfig {
  actions?: RoomActionHandlers;
  timers?: RoomTimerHandlers;
}

export interface RoomMemberHooks {
  onJoin?: (
    member: RoomMemberInfo,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
  onLeave?: (
    member: RoomMemberInfo,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
    reason: string,
  ) => Promise<void> | void;
  onStateChange?: (
    member: RoomMemberInfo,
    state: Record<string, unknown>,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomStateHooks {
  onStateChange?: (
    delta: Record<string, unknown>,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomSignalHooks {
  beforeSend?: (
    event: string,
    payload: unknown,
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<unknown | false | void> | unknown | false | void;
  onSend?: (
    event: string,
    payload: unknown,
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomSessionHooks {
  onReconnect?: (
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
  onDisconnectTimeout?: (
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomHooks {
  lifecycle?: RoomLifecycleHandlers;
  members?: RoomMemberHooks;
  state?: RoomStateHooks;
  signals?: RoomSignalHooks;
  session?: RoomSessionHooks;
}

export interface RoomHandlers {
  lifecycle?: RoomLifecycleHandlers;
  actions?: RoomActionHandlers;
  timers?: RoomTimerHandlers;
}

export function getRoomAccess(roomConfig?: RoomConfig): RoomAccess | undefined {
  return roomConfig?.access;
}

export function getRoomStateConfig(
  roomConfig?: RoomConfig,
): RoomStateConfig | undefined {
  if (roomConfig?.state) return roomConfig.state;
  const handlers = roomConfig?.handlers;
  if (!handlers?.actions && !handlers?.timers) return undefined;
  return {
    actions: handlers.actions,
    timers: handlers.timers,
  };
}

export function getRoomHooks(roomConfig?: RoomConfig): RoomHooks | undefined {
  if (roomConfig?.hooks) return roomConfig.hooks;
  const handlers = roomConfig?.handlers;
  if (!handlers?.lifecycle) return undefined;
  return {
    lifecycle: handlers.lifecycle,
  };
}

export function getRoomHandlers(roomConfig?: RoomConfig): RoomHandlers | undefined {
  const state = getRoomStateConfig(roomConfig);
  const hooks = getRoomHooks(roomConfig);
  if (!state?.actions && !state?.timers && !hooks?.lifecycle) {
    return undefined;
  }
  return {
    actions: state?.actions,
    timers: state?.timers,
    lifecycle: hooks?.lifecycle,
  };
}

export function getRoomLifecycleHandlers(
  roomConfig?: RoomConfig,
): RoomLifecycleHandlers | undefined {
  return getRoomHooks(roomConfig)?.lifecycle;
}

export function getRoomActionHandlers(
  roomConfig?: RoomConfig,
): RoomActionHandlers | undefined {
  return getRoomStateConfig(roomConfig)?.actions;
}

export function getRoomTimerHandlers(
  roomConfig?: RoomConfig,
): RoomTimerHandlers | undefined {
  return getRoomStateConfig(roomConfig)?.timers;
}

function hasEquivalentRecordValues(
  left: object | undefined,
  right: object | undefined,
): boolean {
  if (!left || !right) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => rightRecord[key] === leftRecord[key]);
}

export function normalizeRoomConfig(config: FlareBaseConfig): void {
  const roomConfig = config.room;
  if (!roomConfig) return;
  const handlers = roomConfig.handlers;
  if (!handlers) return;

  if (
    handlers.actions &&
    roomConfig.state?.actions &&
    !hasEquivalentRecordValues(roomConfig.state.actions, handlers.actions)
  ) {
    throw new Error(
      `room cannot define both handlers.actions and state.actions. Use the canonical state.actions shape only once.`,
    );
  }
  if (
    handlers.timers &&
    roomConfig.state?.timers &&
    !hasEquivalentRecordValues(roomConfig.state.timers, handlers.timers)
  ) {
    throw new Error(
      `room cannot define both handlers.timers and state.timers. Use the canonical state.timers shape only once.`,
    );
  }
  if (
    handlers.lifecycle &&
    roomConfig.hooks?.lifecycle &&
    !hasEquivalentRecordValues(roomConfig.hooks.lifecycle, handlers.lifecycle)
  ) {
    throw new Error(
      `room cannot define both handlers.lifecycle and hooks.lifecycle. Use the canonical hooks.lifecycle shape only once.`,
    );
  }

  if (handlers.actions || handlers.timers) {
    roomConfig.state ??= {};
    if (!roomConfig.state.actions && handlers.actions) {
      roomConfig.state.actions = handlers.actions;
    }
    if (!roomConfig.state.timers && handlers.timers) {
      roomConfig.state.timers = handlers.timers;
    }
  }

  if (handlers.lifecycle) {
    roomConfig.hooks ??= {};
    if (!roomConfig.hooks.lifecycle) {
      roomConfig.hooks.lifecycle = handlers.lifecycle;
    }
  }
}

/** Validate room configuration bounds, rate limits, and handler maps. */
export function validateRoomConfig(config: FlareBaseConfig): void {
  // ─── Room Config Validation ───
  const room = config.room;
  if (room) {
    const def = room;
    if (def.maxPlayers !== undefined && (!Number.isFinite(def.maxPlayers) || def.maxPlayers < 1 || def.maxPlayers > 32768)) {
      throw new Error(`room: maxPlayers must be between 1 and 32768.`);
    }
    if (def.maxStateSize !== undefined && (!Number.isFinite(def.maxStateSize) || def.maxStateSize < 1024)) {
      throw new Error(`room: maxStateSize must be at least 1024 bytes (1KB).`);
    }
    if (def.reconnectTimeout !== undefined && (!Number.isFinite(def.reconnectTimeout) || def.reconnectTimeout < 0)) {
      throw new Error(`room: reconnectTimeout must be non-negative.`);
    }
    if (def.stateSaveInterval !== undefined && (!Number.isFinite(def.stateSaveInterval) || def.stateSaveInterval < 0)) {
      throw new Error(`room: stateSaveInterval must be non-negative.`);
    }
    if (def.stateTTL !== undefined && (!Number.isFinite(def.stateTTL) || def.stateTTL < 0)) {
      throw new Error(`room: stateTTL must be non-negative.`);
    }
    if (def.rateLimit !== undefined) {
      if (!def.rateLimit || typeof def.rateLimit !== 'object' || Array.isArray(def.rateLimit)) {
        throw new Error(`room: rateLimit must be an object.`);
      }
      if (!Number.isFinite(def.rateLimit.actions) || def.rateLimit.actions < 1) {
        throw new Error(`room: rateLimit.actions must be at least 1.`);
      }
      if (def.rateLimit.signals !== undefined && (!Number.isFinite(def.rateLimit.signals) || def.rateLimit.signals < 1)) {
        throw new Error(`room: rateLimit.signals must be at least 1.`);
      }
      if (def.rateLimit.admin !== undefined && (!Number.isFinite(def.rateLimit.admin) || def.rateLimit.admin < 1)) {
        throw new Error(`room: rateLimit.admin must be at least 1.`);
      }
    }
    const timers = getRoomTimerHandlers(def);
    if (timers !== undefined) {
      if (typeof timers !== 'object' || timers === null || Array.isArray(timers)) {
        throw new Error(
          `room: timers must be an object of named handlers.`,
        );
      }
      for (const timerName of Object.keys(timers)) {
        if (typeof timers[timerName] !== 'function') {
          throw new Error(
            `room: timers['${timerName}'] must be a function.`,
          );
        }
      }
    }
    const actions = getRoomActionHandlers(def);
    if (actions !== undefined) {
      if (typeof actions !== 'object' || actions === null || Array.isArray(actions)) {
        throw new Error(
          `room: actions must be an object of named handlers.`,
        );
      }
      for (const actionName of Object.keys(actions)) {
        if (typeof actions[actionName] !== 'function') {
          throw new Error(
            `room: actions['${actionName}'] must be a function.`,
          );
        }
      }
    }
  }
}
