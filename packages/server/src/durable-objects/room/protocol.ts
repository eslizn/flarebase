import type {
  AuthContext as SharedAuthContext,
  FlareBaseConfig,
  RoomConfig,
} from '@flarebase/shared';
import type { Env } from '../../types.js';
import { getTrustedClientIp } from '../../lib/client-ip.js';

// ─── Types ───

export interface RoomRuntimeEnv extends Env {
  FLAREBASE_CONFIG?: unknown;
}

export function resolveRoomClientIp(env: RoomRuntimeEnv, request: Request): string | undefined {
  return getTrustedClientIp(env, request);
}

export interface RoomWSMeta {
  authenticated: boolean;
  joined?: boolean;
  authStateLost?: boolean;
  userId?: string;
  sessionId?: string;
  sessionAuthority?: 'session' | 'tokenless-anonymous';
  role?: string;
  auth?: SharedAuthContext;
  ip?: string;
  userAgent?: string;
  connectionId: string;
  lastSeenAt?: number;
}

// Anonymous room actors (e.g. share-link viewers) authenticate without a signed
// token, so the payload is fully client-controlled and MUST be treated as
// untrusted. The client may pick a display subject, but it may NOT choose its
// own privilege level or impersonate an authenticated user:
//   - `role` and `email` are dropped — they are authoritative identity claims
//     that access rules evaluate; accepting them verbatim would let any client
//     send `role: "admin"` and bypass every join/action/admin rule.
//   - `isAnonymous` is forced true — a client cannot claim to be a real,
//     non-anonymous account. Access rules that must exclude anonymous actors
//     should check `auth.isAnonymous` (a client-supplied `subject` is still
//     free-form, so do not treat `auth.id` alone as proof of identity here).
//   - `subject` is isolated under an `anon:` prefix and bounded in length so
//     unverified client payloads cannot collide with authenticated user IDs;
//     client `custom`/`meta` are dropped rather than trusted.
export function normalizeAnonymousRoomAuthPayload(value: unknown): SharedAuthContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const typed = value as Record<string, unknown>;
  if (typed.type !== 'anonymous' || typeof typed.subject !== 'string') {
    return null;
  }

  const subject = typed.subject.trim();
  if (subject.length === 0 || subject.length > 128) {
    return null;
  }

  return {
    id: `anon:${subject}`,
    role: undefined,
    email: undefined,
    isAnonymous: true,
    custom: undefined,
    meta: undefined,
  };
}

export interface PersistedRoomWSAttachment {
  version: 1;
  meta: RoomWSMeta;
  extra?: unknown;
}

export interface PlayerInfo {
  userId: string;
  connectionId: string;
  joinedAt: number;
}

// ─── Constants ───

export const ROOM_SOCKET_ID_TAG = 'room-id:';
export const DEFAULT_MAX_PLAYERS = 100;
export const DEFAULT_MAX_STATE_SIZE = 1048576; // 1MB
export const DEFAULT_RATE_LIMIT_ACTIONS = 10;
export const DEFAULT_RECONNECT_TIMEOUT_MS = 30000;
export const ROOM_CLIENT_LEAVE_CLOSE_CODE = 4005;
export const ROOM_AUTH_STATE_LOST_CLOSE_CODE = 4006;
export const ROOM_AUTH_STATE_LOST_CLOSE_REASON = 'Room authentication state lost';
export const EMPTY_ROOM_CLEANUP_DELAY_MS = 100;
export const DEFAULT_IDLE_TIMEOUT_SEC = 300;
export const ACTION_TIMEOUT_MS = 5000;
export const DEFAULT_ROOM_AUTH_TIMEOUT_MS = 5000;
export const DEFAULT_STATE_SAVE_INTERVAL_MS = 60000; // 1 minute
export const DEFAULT_STATE_TTL_MS = 86400000; // 24 hours
export const DEFAULT_SOCKET_STALE_TIMEOUT_MS = 45000;
// How often the DO wakes (via a durable alarm) to reap sockets that stopped
// heartbeating. Every wake re-arms the alarm, which is a storage write, so this
// is the steady-state write cadence per connected room. It only needs to be
// frequent enough to notice a socket that has been silent for the stale timeout
// (default 45s); polling every 5s meant ~9 alarm writes per stale window and,
// across many rooms in local dev, was a large share of disk I/O. 15s still
// reaps a dead socket within ~one stale window while cutting alarm writes ~3x.
// getSocketHeartbeatCheckIntervalMs() clamps this to staleTimeout/2, so apps
// with a shorter configured timeout still poll proportionally more often.
export const SOCKET_HEARTBEAT_CHECK_INTERVAL_MS = 15000;
export const ROOM_EPHEMERAL_TIMERS_STORAGE_KEY = 'roomEphemeralTimers';
const roomFallbackWarnings = new Set<string>();
export type RoomRateLimitScope = 'actions' | 'signals' | 'admin';

export interface PendingDisconnectDeadline {
  fireAt: number;
  connectionId: string;
}

export interface PersistedRoomEphemeralTimers {
  pendingAuth?: Record<string, number>;
  disconnects?: Record<string, PendingDisconnectDeadline>;
  stateSaveAt?: number | null;
  emptyRoomCleanupAt?: number | null;
  stateTTLAlarmAt?: number | null;
  // NOTE: socketHeartbeatCheckAt is deliberately no longer persisted. It
  // advances every few seconds while sockets are connected and is reconstructed
  // from the live socket set on recovery, so writing it produced a per-room
  // storage write on every heartbeat. Older blobs may still contain the key;
  // it is ignored on read.
}

export function isRoomOperationPublic(
  roomConfig: RoomConfig | undefined,
  operation: 'metadata' | 'join' | 'action',
): boolean {
  if (!roomConfig?.public) return false;
  if (roomConfig.public === true) return true;
  return !!roomConfig.public[operation];
}

export function getRoomHooks(roomConfig?: RoomConfig | null) {
  return roomConfig?.hooks;
}

export function getRoomLifecycleHandlers(roomConfig?: RoomConfig | null) {
  return getRoomHooks(roomConfig)?.lifecycle ?? roomConfig?.handlers?.lifecycle;
}

export function getRoomActionHandlers(roomConfig?: RoomConfig | null) {
  return roomConfig?.state?.actions ?? roomConfig?.handlers?.actions;
}

export function getRoomTimerHandlers(roomConfig?: RoomConfig | null) {
  return roomConfig?.state?.timers ?? roomConfig?.handlers?.timers;
}

export function warnRoomDevelopmentFallback(
  operation: 'join' | 'action',
): void {
  const warningKey = operation;
  if (roomFallbackWarnings.has(warningKey)) {
    return;
  }
  roomFallbackWarnings.add(warningKey);
  console.warn(
    `[Room] ${warningKey} is allowed because release=false and no explicit room rule was found. `
    + `This fallback is local-dev only. Add room.access.${operation} or set `
    + `room.public.${operation}=true to make the behavior explicit.`,
  );
}

export function resolveRoomAuthTimeoutMs(config?: FlareBaseConfig): number {
  const value = config?.databaseLive?.authTimeoutMs;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_ROOM_AUTH_TIMEOUT_MS;
  }
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : DEFAULT_ROOM_AUTH_TIMEOUT_MS;
}

// ─── Compute delta between two states ───

export function computeDelta(
  oldState: Record<string, unknown>,
  newState: Record<string, unknown>,
): Record<string, unknown> | null {
  const delta: Record<string, unknown> = {};
  let hasChanges = false;

  for (const key of Object.keys(newState)) {
    if (JSON.stringify(oldState[key]) !== JSON.stringify(newState[key])) {
      delta[key] = newState[key];
      hasChanges = true;
    }
  }
  for (const key of Object.keys(oldState)) {
    if (!(key in newState)) {
      delta[key] = null;
      hasChanges = true;
    }
  }

  return hasChanges ? delta : null;
}

// ─── structuredClone polyfill (in case not available in older runtimes) ───

export function cloneState(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj));
}

export function cloneRoomWSMeta(meta: RoomWSMeta): RoomWSMeta {
  return {
    authenticated: meta.authenticated,
    joined: meta.joined === true,
    authStateLost: meta.authStateLost === true,
    userId: meta.userId,
    sessionId: meta.sessionId,
    sessionAuthority: meta.sessionAuthority,
    role: meta.role,
    auth: meta.auth
      ? {
          ...meta.auth,
          custom: meta.auth.custom ? cloneState(meta.auth.custom as Record<string, unknown>) : undefined,
          meta: meta.auth.meta ? cloneState(meta.auth.meta as Record<string, unknown>) : undefined,
        }
      : undefined,
    ip: meta.ip,
    userAgent: meta.userAgent,
    connectionId: meta.connectionId,
    lastSeenAt: meta.lastSeenAt,
  };
}

export function isPersistedRoomWSAttachment(value: unknown): value is PersistedRoomWSAttachment {
  return typeof value === 'object'
    && value !== null
    && (value as PersistedRoomWSAttachment).version === 1
    && typeof (value as PersistedRoomWSAttachment).meta === 'object'
    && (value as PersistedRoomWSAttachment).meta !== null;
}
