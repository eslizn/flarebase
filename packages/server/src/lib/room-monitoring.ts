import type { WorkerKv } from './cloudflare/binding-types.js';
import { isRoomId, roomActorName } from './room-runtime.js';

export interface RoomMonitoringSnapshot {
  roomId: string;
  activeConnections: number;
  authenticatedConnections: number;
  updatedAt: string;
}

export interface RoomMonitoringStats {
  activeConnections: number;
  authenticatedConnections: number;
  channels: number;
  channelDetails: Array<{ channel: string; subscribers: number }>;
}

const ROOM_MONITORING_PREFIX = 'monitoring:room-id:';
const ROOM_MONITORING_TTL_SECONDS = 600;

function emptyRoomMonitoringStats(): RoomMonitoringStats {
  return {
    activeConnections: 0,
    authenticatedConnections: 0,
    channels: 0,
    channelDetails: [],
  };
}

function buildRoomMonitoringKey(roomId: string): string {
  return `${ROOM_MONITORING_PREFIX}${roomId}`;
}

function isRoomMonitoringSnapshot(value: unknown): value is RoomMonitoringSnapshot {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  return (
    isRoomId(raw.roomId)
    && typeof raw.activeConnections === 'number'
    && typeof raw.authenticatedConnections === 'number'
  );
}

export async function persistRoomMonitoringSnapshot(
  kv: WorkerKv | undefined,
  snapshot: RoomMonitoringSnapshot | null,
): Promise<void> {
  if (!kv || !snapshot || !isRoomId(snapshot.roomId)) return;

  const key = buildRoomMonitoringKey(snapshot.roomId);
  if (snapshot.activeConnections <= 0) {
    await kv.delete(key);
    return;
  }

  await kv.put(key, JSON.stringify(snapshot), {
    ttlSeconds: ROOM_MONITORING_TTL_SECONDS,
  });
}

export async function fetchRoomMonitoringStatsFromKv(
  kv: WorkerKv | undefined,
): Promise<RoomMonitoringStats> {
  if (!kv) return emptyRoomMonitoringStats();

  const snapshots: RoomMonitoringSnapshot[] = [];
  let cursor: string | undefined;

  do {
    const page = await kv.list({ prefix: ROOM_MONITORING_PREFIX, cursor });
    const pageSnapshots = await Promise.all(
      page.keys.map(async key => {
        const value = await kv.get(key);
        if (value === null) return null;
        try {
          const parsed: unknown = JSON.parse(value);
          return parsed;
        } catch {
          // Samples can disappear or contain invalid data; skip only that key.
          return null;
        }
      }),
    );

    for (const entry of pageSnapshots) {
      if (isRoomMonitoringSnapshot(entry) && entry.activeConnections > 0) {
        snapshots.push(entry);
      }
    }

    cursor = page.cursor;
  } while (cursor);

  const channelDetails = snapshots
    .map((snapshot) => ({
      channel: roomActorName(snapshot.roomId),
      subscribers: snapshot.activeConnections,
    }))
    .sort((a, b) => b.subscribers - a.subscribers);

  return {
    activeConnections: snapshots.reduce((sum, snapshot) => sum + snapshot.activeConnections, 0),
    authenticatedConnections: snapshots.reduce(
      (sum, snapshot) => sum + snapshot.authenticatedConnections,
      0,
    ),
    channels: channelDetails.length,
    channelDetails,
  };
}
