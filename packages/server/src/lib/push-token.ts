import type { WorkerKv } from './cloudflare/binding-types.js';

// ─── Push Log ───

const LOG_TTL_SECONDS = 24 * 60 * 60; // 24 hours

export interface PushLogEntry {
  sentAt: string;
  userId: string;
  platform: string;
  status: 'sent' | 'failed' | 'removed';
  collapseId?: string;
  error?: string;
  runId?: string;
  probeId?: string;
  title?: string;
  body?: string;
  target?: string;
  topic?: string;
}

/**
 * Store a push send log entry (24h TTL).
 */
export async function storePushLog(
  kv: WorkerKv,
  userId: string,
  entry: PushLogEntry,
): Promise<void> {
  const logKey = `push:log:${userId}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
  await kv.put(logKey, JSON.stringify(entry), { ttlSeconds: LOG_TTL_SECONDS });
}

/**
 * Get push send logs for a user (last 24h).
 */
export async function getPushLogs(
  kv: WorkerKv,
  userId: string,
  limit: number = 50,
): Promise<PushLogEntry[]> {
  const result = await kv.list({ prefix: `push:log:${userId}:`, limit });
  const entries: PushLogEntry[] = [];

  for (const key of result.keys) {
    const raw = await kv.get(key);
    if (raw) {
      try {
        entries.push(JSON.parse(raw) as PushLogEntry);
      } catch { /* skip corrupted */ }
    }
  }

  return entries;
}
