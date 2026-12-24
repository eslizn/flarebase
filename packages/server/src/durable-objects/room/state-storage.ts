import {
  DEFAULT_STATE_TTL_MS,
  ROOM_EPHEMERAL_TIMERS_STORAGE_KEY,
  type PendingDisconnectDeadline,
  type PersistedRoomEphemeralTimers,
} from './protocol.js';

export interface RoomStateSnapshot {
  sharedState: Record<string, unknown>;
  playerStates: Map<string, Record<string, unknown>>;
  serverState: Record<string, unknown>;
  sharedVersion: number;
  playerVersions: Map<string, number>;
  timers: Map<string, { fireAt: number; data?: unknown }>;
  metadata: Record<string, unknown>;
  pendingAuth: Map<string, number>;
  disconnectTimers: Map<string, PendingDisconnectDeadline>;
  stateSaveAt: number | null;
  emptyRoomCleanupAt: number | null;
  stateTTLAlarmAt: number | null;
}

const textEncoder = new TextEncoder();

export function computeTotalStateSize(
  sharedState: Record<string, unknown>,
  playerStates: ReadonlyMap<string, Record<string, unknown>>,
  serverState: Record<string, unknown>,
): number {
  let size = textEncoder.encode(JSON.stringify(sharedState)).byteLength;
  for (const state of playerStates.values()) {
    size += textEncoder.encode(JSON.stringify(state)).byteLength;
  }
  size += textEncoder.encode(JSON.stringify(serverState)).byteLength;
  return size;
}

export async function persistRoomStateSnapshot(
  storage: DurableObjectStorage,
  snapshot: Pick<
    RoomStateSnapshot,
    'sharedState' | 'playerStates' | 'serverState' | 'sharedVersion' | 'playerVersions' | 'timers'
  >,
): Promise<void> {
  await storage.put('roomState', {
    sharedState: snapshot.sharedState,
    playerStates: Object.fromEntries(snapshot.playerStates),
    serverState: snapshot.serverState,
    sharedVersion: snapshot.sharedVersion,
    playerVersions: Object.fromEntries(snapshot.playerVersions),
    savedAt: Date.now(),
  });
  if (snapshot.timers.size > 0) {
    await storage.put('roomTimers', Object.fromEntries(snapshot.timers));
  } else {
    await storage.delete('roomTimers');
  }
}

export async function recoverRoomStateSnapshot(
  storage: DurableObjectStorage,
  stateTTL: number = DEFAULT_STATE_TTL_MS,
): Promise<RoomStateSnapshot> {
  const saved = await storage.get('roomState') as Record<string, unknown> | undefined;

  let sharedState: Record<string, unknown> = {};
  let serverState: Record<string, unknown> = {};
  let sharedVersion = 0;
  let playerStates = new Map<string, Record<string, unknown>>();
  let playerVersions = new Map<string, number>();

  if (saved && typeof saved.savedAt === 'number' && (Date.now() - saved.savedAt) < stateTTL) {
    sharedState = (saved.sharedState as Record<string, unknown>) ?? {};
    serverState = (saved.serverState as Record<string, unknown>) ?? {};
    sharedVersion = (saved.sharedVersion as number) ?? 0;

    const playerStatesObj = (saved.playerStates as Record<string, Record<string, unknown>>) ?? {};
    playerStates = new Map(Object.entries(playerStatesObj));

    const playerVersionsObj = (saved.playerVersions as Record<string, number>) ?? {};
    playerVersions = new Map(Object.entries(playerVersionsObj));
  } else {
    await storage.delete('roomState');
    await storage.delete('roomTimers');
  }

  const savedTimers = await storage.get('roomTimers') as Record<string, { fireAt: number; data?: unknown }> | undefined;
  const timers = savedTimers
    ? new Map(Object.entries(savedTimers))
    : new Map<string, { fireAt: number; data?: unknown }>();

  const savedMeta = await storage.get('roomMetadata') as Record<string, unknown> | undefined;
  const metadata = savedMeta ?? {};

  const savedEphemeral = await storage.get(ROOM_EPHEMERAL_TIMERS_STORAGE_KEY) as PersistedRoomEphemeralTimers | undefined;
  const pendingAuth = savedEphemeral?.pendingAuth
    ? new Map(
        Object.entries(savedEphemeral.pendingAuth)
          .map(([connectionId, fireAt]) => [connectionId, Number(fireAt)]),
      )
    : new Map<string, number>();
  const disconnectTimers = savedEphemeral?.disconnects
    ? new Map(
        Object.entries(savedEphemeral.disconnects)
          .map(([userId, timer]) => [userId, { fireAt: Number(timer.fireAt), connectionId: timer.connectionId }]),
      )
    : new Map<string, PendingDisconnectDeadline>();

  return {
    sharedState,
    serverState,
    sharedVersion,
    playerStates,
    playerVersions,
    timers,
    metadata,
    pendingAuth,
    disconnectTimers,
    stateSaveAt: typeof savedEphemeral?.stateSaveAt === 'number' ? savedEphemeral.stateSaveAt : null,
    emptyRoomCleanupAt: typeof savedEphemeral?.emptyRoomCleanupAt === 'number' ? savedEphemeral.emptyRoomCleanupAt : null,
    stateTTLAlarmAt: typeof savedEphemeral?.stateTTLAlarmAt === 'number' ? savedEphemeral.stateTTLAlarmAt : null,
  };
}

export interface SerializedEphemeralTimers {
  serialized: string | null;
  payload: PersistedRoomEphemeralTimers | null;
}

export function serializeEphemeralTimersSnapshot(input: {
  pendingAuth: ReadonlyMap<string, number>;
  disconnectTimers: ReadonlyMap<string, PendingDisconnectDeadline>;
  stateSaveAt: number | null;
  emptyRoomCleanupAt: number | null;
  stateTTLAlarmAt: number | null;
}): SerializedEphemeralTimers {
  const pendingAuth = Object.fromEntries(input.pendingAuth);
  const disconnects = Object.fromEntries(input.disconnectTimers);
  const { stateSaveAt, emptyRoomCleanupAt, stateTTLAlarmAt } = input;
  const isEmpty =
    Object.keys(pendingAuth).length === 0
    && Object.keys(disconnects).length === 0
    && stateSaveAt === null
    && emptyRoomCleanupAt === null
    && stateTTLAlarmAt === null;

  if (isEmpty) {
    return { serialized: null, payload: null };
  }
  const payload: PersistedRoomEphemeralTimers = {
    pendingAuth,
    disconnects,
    stateSaveAt,
    emptyRoomCleanupAt,
    stateTTLAlarmAt,
  };
  return { serialized: JSON.stringify(payload), payload };
}
