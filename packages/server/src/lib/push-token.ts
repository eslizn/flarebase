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

const MAX_PUSH_LOG_SCAN_KEYS = 1000;

/**
 * Redact a raw push device token for log storage so logs never expose usable tokens.
 */
export async function redactPushToken(token: string): Promise<string> {
  if (!token) return '';
  const data = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 4; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `sha256:${hex}`;
}

function parsePushLogTimestamp(key: string): number {
  const parts = key.split(':');
  const ts = Number(parts[parts.length - 2]);
  return Number.isFinite(ts) ? ts : 0;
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
 * Get push send logs for a user (last 24h, newest first).
 */
export async function getPushLogs(
  kv: WorkerKv,
  userId: string,
  limit: number = 50,
): Promise<PushLogEntry[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 50;
  const prefix = `push:log:${userId}:`;
  const allKeys: string[] = [];
  let cursor: string | undefined;

  while (allKeys.length < MAX_PUSH_LOG_SCAN_KEYS) {
    const result = await kv.list({
      prefix,
      limit: Math.min(1000, MAX_PUSH_LOG_SCAN_KEYS - allKeys.length),
      ...(cursor ? { cursor } : {}),
    });
    allKeys.push(...result.keys);
    if (!result.cursor || result.keys.length === 0) break;
    cursor = result.cursor;
  }

  allKeys.sort((a, b) => {
    const diff = parsePushLogTimestamp(b) - parsePushLogTimestamp(a);
    return diff !== 0 ? diff : b.localeCompare(a);
  });

  const entries: PushLogEntry[] = [];
  for (const key of allKeys.slice(0, safeLimit)) {
    const raw = await kv.get(key);
    if (raw) {
      try {
        entries.push(JSON.parse(raw) as PushLogEntry);
      } catch { /* skip corrupted */ }
    }
  }

  return entries;
}
