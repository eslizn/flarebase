import type { WorkerKv } from '../lib/cloudflare/binding-types.js';
/** Unit tests for KV-backed delivery logs; device storage is tested against Worker D1. */
import { describe, it, expect } from 'vitest';
import {
  storePushLog,
  getPushLogs,
} from '../lib/push-token.js';
import type { PushLogEntry } from '../lib/push-token.js';

// ─── Mock KV port ────────────────────────────────────────────────────────

interface MockKVStore {
  data: Record<string, { value: string; options?: { ttlSeconds?: number } }>;
}

function createMockKV(): WorkerKv & { _store: MockKVStore } {
  const store: MockKVStore = { data: {} };

  const kv: WorkerKv & { _store: MockKVStore } = {
    get: async (key: string) => store.data[key]?.value ?? null,
    getJson: async key => store.data[key] ? JSON.parse(store.data[key].value) : null,
    put: async (key: string, value: string, options?: { ttlSeconds?: number }) => {
      store.data[key] = { value, options };
    },
    delete: async (key: string) => {
      delete store.data[key];
    },
    list: async (opts) => {
      const keys = Object.keys(store.data)
        .filter(k => k.startsWith(opts.prefix ?? ''))
        .slice(0, opts.limit ?? 100);
      return { keys };
    },
    _store: store,
  };

  return kv;
}

// ─── storePushLog ────────────────────────────────────────────────────────────

describe('storePushLog', () => {
  it('stores log entry with TTL', async () => {
    const kv = createMockKV();
    const entry: PushLogEntry = {
      sentAt: '2024-01-01T00:00:00Z',
      userId: 'user-1',
      platform: 'ios',
      status: 'sent',
    };

    await storePushLog(kv, 'user-1', entry);

    const keys = Object.keys(kv._store.data).filter((k) => k.startsWith('push:log:user-1:'));
    expect(keys).toHaveLength(1);

    // Verify TTL was set (24 hours = 86400 seconds)
    const stored = kv._store.data[keys[0]];
    expect(stored.options?.ttlSeconds).toBe(86400);

    // Verify content
    const parsed = JSON.parse(stored.value);
    expect(parsed.status).toBe('sent');
    expect(parsed.platform).toBe('ios');
  });

  it('stores log with error info', async () => {
    const kv = createMockKV();
    const entry: PushLogEntry = {
      sentAt: '2024-01-01T00:00:00Z',
      userId: 'user-1',
      platform: 'android',
      status: 'failed',
      error: 'FCM_INVALID_TOKEN',
    };

    await storePushLog(kv, 'user-1', entry);

    const keys = Object.keys(kv._store.data).filter((k) => k.startsWith('push:log:user-1:'));
    const parsed = JSON.parse(kv._store.data[keys[0]].value);
    expect(parsed.status).toBe('failed');
    expect(parsed.error).toBe('FCM_INVALID_TOKEN');
  });
});

// ─── getPushLogs ─────────────────────────────────────────────────────────────

describe('getPushLogs', () => {
  it('returns empty array when no logs', async () => {
    const kv = createMockKV();
    const logs = await getPushLogs(kv, 'user-1');
    expect(logs).toEqual([]);
  });

  it('returns stored log entries', async () => {
    const kv = createMockKV();
    const entry: PushLogEntry = {
      sentAt: '2024-01-01T00:00:00Z',
      userId: 'user-1',
      platform: 'ios',
      status: 'sent',
    };
    await storePushLog(kv, 'user-1', entry);

    const logs = await getPushLogs(kv, 'user-1');
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('sent');
  });

  it('skips corrupted log entries', async () => {
    const kv = createMockKV();

    // Store a valid entry
    const entry: PushLogEntry = {
      sentAt: '2024-01-01T00:00:00Z',
      userId: 'user-1',
      platform: 'ios',
      status: 'sent',
    };
    await storePushLog(kv, 'user-1', entry);

    // Manually corrupt another entry
    kv._store.data['push:log:user-1:999:xxxx'] = { value: 'not-json' };

    const logs = await getPushLogs(kv, 'user-1');
    // Should have 1 valid + 1 skipped = 1 returned
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('sent');
  });

  it('respects limit parameter', async () => {
    const kv = createMockKV();
    for (let i = 0; i < 5; i++) {
      await storePushLog(kv, 'user-1', {
        sentAt: `2024-01-0${i + 1}T00:00:00Z`,
        userId: 'user-1',
        platform: 'ios',
        status: 'sent',
      });
    }

    const logs = await getPushLogs(kv, 'user-1', 3);
    expect(logs.length).toBeLessThanOrEqual(3);
  });
});
