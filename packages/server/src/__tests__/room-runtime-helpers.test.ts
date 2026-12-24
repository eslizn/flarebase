import { describe, expect, it, vi } from 'vitest';
import {
  cloneRoomWSMeta,
  computeDelta,
  isPersistedRoomWSAttachment,
  isRoomOperationPublic,
  normalizeAnonymousRoomAuthPayload,
  resolveRoomAuthTimeoutMs,
} from '../durable-objects/room/protocol.js';
import { RoomRateLimiter } from '../durable-objects/room/rate-limiter.js';
import {
  computeTotalStateSize,
  persistRoomStateSnapshot,
  recoverRoomStateSnapshot,
  serializeEphemeralTimersSnapshot,
} from '../durable-objects/room/state-storage.js';

function createMemoryStorage() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => store.delete(key)),
  } as unknown as DurableObjectStorage & { store: Map<string, unknown> };
}

describe('durable-objects/room/protocol helpers', () => {
  it('normalizes anonymous room auth payloads safely and drops privileged fields', () => {
    expect(
      normalizeAnonymousRoomAuthPayload({
        type: 'anonymous',
        subject: ' guest-1 ',
        role: 'admin',
        email: 'spoof@example.com',
      }),
    ).toEqual({
      id: 'anon:guest-1',
      role: undefined,
      email: undefined,
      isAnonymous: true,
      custom: undefined,
      meta: undefined,
    });
    expect(normalizeAnonymousRoomAuthPayload({ type: 'user', subject: 'u1' })).toBeNull();
    expect(normalizeAnonymousRoomAuthPayload({ type: 'anonymous', subject: '   ' })).toBeNull();
  });

  it('computes deltas, clones WS metadata, and validates persisted attachments', () => {
    expect(computeDelta({ a: 1, b: 2 }, { a: 1, c: 3 })).toEqual({ c: 3, b: null });
    expect(computeDelta({ a: 1 }, { a: 1 })).toBeNull();

    const meta = cloneRoomWSMeta({
      authenticated: true,
      connectionId: 'conn-1',
      auth: { id: 'u1', custom: { level: 2 } },
    });
    expect(meta.joined).toBe(false);
    expect(meta.authStateLost).toBe(false);
    expect(isPersistedRoomWSAttachment({ version: 1, meta })).toBe(true);
    expect(isPersistedRoomWSAttachment({ version: 2, meta })).toBe(false);
  });

  it('evaluates public operations and auth timeouts', () => {
    expect(isRoomOperationPublic({ public: true }, 'join')).toBe(true);
    expect(isRoomOperationPublic({ public: { metadata: true } }, 'join')).toBe(false);
    expect(resolveRoomAuthTimeoutMs(undefined)).toBe(5000);
    expect(resolveRoomAuthTimeoutMs({ databaseLive: { authTimeoutMs: 1200.9 } })).toBe(1200);
  });
});

describe('durable-objects/room/rate-limiter', () => {
  it('enforces per-scope token bucket limits and clears closed connections', () => {
    const limiter = new RoomRateLimiter();
    expect(limiter.check('c1', 'actions', { actions: 2 }, 1000)).toBe(true);
    expect(limiter.check('c1', 'actions', { actions: 2 }, 1000)).toBe(true);
    expect(limiter.check('c1', 'actions', { actions: 2 }, 1000)).toBe(false);
    // Refill after 500ms at 2 tokens/sec yields 1 token.
    expect(limiter.check('c1', 'actions', { actions: 2 }, 1500)).toBe(true);
    limiter.clear('c1');
    expect(limiter.check('c1', 'actions', { actions: 2 }, 1500)).toBe(true);
  });
});

describe('durable-objects/room/state-storage', () => {
  it('measures state size and persists/recovers snapshots cleanly', async () => {
    const storage = createMemoryStorage();
    const playerStates = new Map<string, Record<string, unknown>>([['u1', { hp: 10 }]]);
    const playerVersions = new Map<string, number>([['u1', 3]]);
    const timers = new Map<string, { fireAt: number; data?: unknown }>([['tick', { fireAt: 9999 }]]);

    expect(computeTotalStateSize({ round: 1 }, playerStates, { secret: true })).toBeGreaterThan(0);

    await persistRoomStateSnapshot(storage, {
      sharedState: { round: 1 },
      playerStates,
      serverState: { secret: true },
      sharedVersion: 2,
      playerVersions,
      timers,
    });

    const recovered = await recoverRoomStateSnapshot(storage, 60_000);
    expect(recovered.sharedState).toEqual({ round: 1 });
    expect(recovered.sharedVersion).toBe(2);
    expect(recovered.playerStates.get('u1')).toEqual({ hp: 10 });
    expect(recovered.timers.get('tick')).toEqual({ fireAt: 9999 });

    const expired = await recoverRoomStateSnapshot(storage, -1);
    expect(expired.sharedState).toEqual({});
    expect(storage.delete).toHaveBeenCalledWith('roomState');
    expect(storage.delete).toHaveBeenCalledWith('roomTimers');
  });

  it('serializes empty and non-empty ephemeral timer snapshots', () => {
    expect(
      serializeEphemeralTimersSnapshot({
        pendingAuth: new Map(),
        disconnectTimers: new Map(),
        stateSaveAt: null,
        emptyRoomCleanupAt: null,
        stateTTLAlarmAt: null,
      }),
    ).toEqual({ serialized: null, payload: null });

    const nonEmpty = serializeEphemeralTimersSnapshot({
      pendingAuth: new Map([['c1', 123]]),
      disconnectTimers: new Map(),
      stateSaveAt: 456,
      emptyRoomCleanupAt: null,
      stateTTLAlarmAt: null,
    });
    expect(nonEmpty.payload?.pendingAuth).toEqual({ c1: 123 });
    expect(nonEmpty.serialized).toContain('"stateSaveAt":456');
  });
});
