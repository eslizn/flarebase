import type { D1AuthPersistence as AuthDb } from './auth-persistence.js';
import type { DeviceInfo } from './auth-record-types.js';

// Device tokens are stored only in the deployment DB.

// ─── Constants ───

/** Maximum devices per user */
const MAX_DEVICES_PER_USER = 10;

interface PushDeviceRow {
  deviceId: string;
  token: string;
  platform: string;
  updatedAt: string;
  deviceInfo: string | null;
  metadata: string | null;
}

function parseJsonObject(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function getDevicesForUser(authDb: AuthDb, userId: string): Promise<DeviceInfo[]> {
  const rows = await authDb.query<PushDeviceRow>(
    `SELECT deviceId, token, platform, updatedAt, deviceInfo, metadata
       FROM _push_devices
      WHERE userId = ?
      ORDER BY updatedAt ASC, deviceId ASC`,
    [userId],
  );
  return rows.map((row) => ({
    deviceId: row.deviceId,
    token: row.token,
    platform: row.platform,
    updatedAt: row.updatedAt,
    deviceInfo: parseJsonObject(row.deviceInfo) as DeviceInfo['deviceInfo'],
    metadata: parseJsonObject(row.metadata),
  }));
}

export async function getDevicesForUsers(
  authDb: AuthDb,
  userIds: string[],
): Promise<Array<DeviceInfo & { userId: string }>> {
  const uniqueIds = Array.from(new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (uniqueIds.length === 0) return [];

  const results: Array<DeviceInfo & { userId: string }> = [];
  const CHUNK_SIZE = 90;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await authDb.query<PushDeviceRow & { userId: string }>(
      `SELECT userId, deviceId, token, platform, updatedAt, deviceInfo, metadata
         FROM _push_devices
        WHERE userId IN (${placeholders})
        ORDER BY userId ASC, updatedAt ASC, deviceId ASC`,
      chunk,
    );
    for (const row of rows) {
      results.push({
        userId: row.userId,
        deviceId: row.deviceId,
        token: row.token,
        platform: row.platform,
        updatedAt: row.updatedAt,
        deviceInfo: parseJsonObject(row.deviceInfo) as DeviceInfo['deviceInfo'],
        metadata: parseJsonObject(row.metadata),
      });
    }
  }
  return results;
}

/** Upsert a device and evict the oldest excess registrations in one D1 transaction. */
export async function registerToken(
  authDb: AuthDb,
  userId: string,
  deviceId: string,
  token: string,
  platform: string,
  deviceInfo?: DeviceInfo['deviceInfo'],
  metadata?: Record<string, unknown>,
): Promise<void> {
  await authDb.batch([
    {
      sql: `INSERT INTO _push_devices (userId, deviceId, token, platform, updatedAt, deviceInfo, metadata)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(userId, deviceId) DO UPDATE SET
              token = excluded.token, platform = excluded.platform, updatedAt = excluded.updatedAt,
              deviceInfo = excluded.deviceInfo, metadata = excluded.metadata`,
      params: [
        userId, deviceId, token, platform, new Date().toISOString(),
        deviceInfo ? JSON.stringify(deviceInfo) : null,
        metadata ? JSON.stringify(metadata) : null,
      ],
    },
    {
      sql: `DELETE FROM _push_devices WHERE rowid IN (
              SELECT rowid FROM _push_devices WHERE userId = ?
                ORDER BY updatedAt DESC, rowid DESC LIMIT -1 OFFSET ?
            )`,
      params: [userId, MAX_DEVICES_PER_USER],
    },
  ]);
}

export async function unregisterToken(authDb: AuthDb, userId: string, deviceId: string): Promise<void> {
  await authDb.run('DELETE FROM _push_devices WHERE userId = ? AND deviceId = ?', [userId, deviceId]);
}

/** An FCM failure must not delete a replacement token registered while the send was in flight. */
export async function removeInvalidToken(
  authDb: AuthDb, userId: string, deviceId: string, token: string,
): Promise<boolean> {
  const row = await authDb.first(
    'DELETE FROM _push_devices WHERE userId = ? AND deviceId = ? AND token = ? RETURNING deviceId',
    [userId, deviceId, token],
  );
  return row !== null;
}

/** Patch metadata without recreating a deleted device or overwriting a refreshed token. */
export async function updateDeviceMetadata(
  authDb: AuthDb, userId: string, deviceId: string, metadata: Record<string, unknown>,
): Promise<boolean> {
  const row = await authDb.first(
    'UPDATE _push_devices SET metadata = ?, updatedAt = ? WHERE userId = ? AND deviceId = ? RETURNING deviceId',
    [JSON.stringify(metadata), new Date().toISOString(), userId, deviceId],
  );
  return row !== null;
}
