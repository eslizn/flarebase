import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
import { Hono } from 'hono';
import { defineConfig, FlareBaseError } from '@flarebase/shared';
import { setConfig } from '../lib/runtime-config.js';
import { corsMiddleware, wildcardToRegex } from '../middleware/cors.js';
import { resolveAdminDataScope } from '../lib/service-key.js';
import { getPushLogs, redactPushToken, storePushLog } from '../lib/push-token.js';
import { generateFTS5DDL } from '../lib/cloudflare/database/schema-fts.js';
import { buildListQuery, buildSearchQuery, sqliteFtsNeedsSubstringFallback } from '../lib/cloudflare/database/query-engine.js';
import { isIpInCidr } from '../lib/cidr.js';
import { validateInsert } from '../lib/validation.js';
import { resolveAdminAssetPath } from '../lib/admin-assets.js';
import {
  clearRuntimeSettingsCache,
  encryptSettingPayload,
  hydrateRuntimeSettings,
} from '../lib/runtime-settings.js';
import { resolveCaptchaConfig } from '../middleware/captcha-verify.js';
import { analyticsApi } from '../routes/analytics-api.js';
import { adminRoute } from '../routes/admin.js';
import { INTERNAL_STORAGE_NAMESPACE } from '../lib/signed-upload-grants.js';
import { RoomRuntime } from '../durable-objects/rooms-do.js';
import { LogsDO } from '../durable-objects/logs-do.js';

function makeTestApp() {
  const app = new Hono();
  app.onError((err, c) => (
    err instanceof FlareBaseError
      ? c.json(err.toJSON(), err.code as 400)
      : c.json({ code: 500, message: err instanceof Error ? err.message : 'Internal error' }, 500)
  ));
  return app;
}

function makeExecutionCtx() {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as never;
}

function makeMockD1(rows: Array<Record<string, unknown>>) {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  return {
    updates,
    prepare(sql: string) {
      let bound: unknown[] = [];
      return {
        bind(...params: unknown[]) {
          bound = params;
          return this;
        },
        async all() {
          return { results: rows };
        },
        async run() {
          updates.push({ sql, params: bound });
          return { success: true };
        },
      };
    },
  };
}

describe('Audit Batch 1 security and runtime fixes', () => {
  afterEach(() => {
    setConfig({});
    clearRuntimeSettingsCache();
  });

  it('CORS includes X-FlareBase-Locale, disables implicit localhost in release mode, tightens wildcards, and preserves Vary: Origin', async () => {
    expect(wildcardToRegex('https://*.example.com').test('https://app.example.com')).toBe(true);
    expect(wildcardToRegex('https://*.example.com').test('https://a.evil.com/.example.com')).toBe(false);

    setConfig(defineConfig({ release: false }));
    const devApp = new Hono();
    devApp.use('*', corsMiddleware);
    devApp.get('/ok', (c) => c.text('ok', 200, { Vary: 'Accept-Encoding' }));

    const devRes = await devApp.request('http://localhost/ok', {
      headers: { Origin: 'http://localhost:5174' },
    });
    expect(devRes.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5174');
    expect(devRes.headers.get('Access-Control-Allow-Headers')).toContain('X-FlareBase-Locale');
    expect(devRes.headers.get('Vary')).toBe('Accept-Encoding, Origin');

    setConfig(defineConfig({ release: true }));
    const relApp = new Hono();
    relApp.use('*', corsMiddleware);
    relApp.get('/ok', (c) => c.text('ok'));
    const relGet = await relApp.request('https://api.example.com/ok', {
      headers: { Origin: 'http://localhost:5174' },
    });
    expect(relGet.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const relOptions = await relApp.request('https://api.example.com/ok', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(relOptions.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(relOptions.headers.get('Vary')).toBe('Origin');
  });

  it('enforces admin:data:menu:actions:execute separately from admin:data:tables:write', async () => {
    expect(resolveAdminDataScope('/admin/api/data/menu/posts/actions/publish', 'POST')).toBe('admin:data:menu:actions:execute');
    expect(resolveAdminDataScope('/admin/api/data/menu/posts', 'GET')).toBe('admin:data:tables:read');

    const handlerSpy = vi.fn(async () => ({ message: 'done' }));
    setConfig(defineConfig({
      database: { tables: { posts: { schema: { title: { type: 'string' } } } } },
      admin: {
        menu: [{
          id: 'posts',
          table: 'posts',
          label: 'Posts',
          actions: [{ id: 'publish', label: 'Publish', scope: 'page', handler: handlerSpy }],
        }],
      },
      serviceKeys: {
        keys: [
          { kid: 'narrow', tier: 'scoped', scopes: ['admin:data:tables:write'], secretSource: 'inline', inlineSecret: 'jb_narrow_secret' },
          { kid: 'exec', tier: 'scoped', scopes: ['admin:data:menu:actions:execute'], secretSource: 'inline', inlineSecret: 'jb_exec_secret' },
        ],
      },
    }));

    const app = makeTestApp();
    app.route('/admin/api', adminRoute as never);

    const denied = await app.fetch(new Request('http://localhost/admin/api/data/menu/posts/actions/publish', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FlareBase-Service-Key': 'jb_narrow_secret',
      },
      body: JSON.stringify({}),
    }), {} as never, makeExecutionCtx());
    expect(denied.status).toBe(401);
    expect(handlerSpy).not.toHaveBeenCalled();

    const allowed = await app.fetch(new Request('http://localhost/admin/api/data/menu/posts/actions/publish', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FlareBase-Service-Key': 'jb_exec_secret',
      },
      body: JSON.stringify({}),
    }), {} as never, makeExecutionCtx());
    expect(allowed.status).toBe(200);
    expect(handlerSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks reserved/unconfigured buckets and traversal keys on admin storage routes', async () => {
    setConfig(defineConfig({
      storage: { buckets: { uploads: { access: { read: () => true } } } },
      serviceKeys: {
        keys: [
          { kid: 'st', tier: 'scoped', scopes: ['admin:data:storage:read', 'admin:data:storage:write'], secretSource: 'inline', inlineSecret: 'jb_st_secret' },
        ],
      },
    }));
    const listSpy = vi.fn(async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }));
    const env = {
      STORAGE: { list: listSpy, get: vi.fn(), delete: vi.fn(), head: vi.fn(), put: vi.fn() },
    };

    const app = makeTestApp();
    app.route('/admin/api', adminRoute as never);

    const reservedRes = await app.request(`http://localhost/admin/api/data/storage/buckets/${INTERNAL_STORAGE_NAMESPACE}/objects`, {
      headers: { 'X-FlareBase-Service-Key': 'jb_st_secret' },
    }, env as never);
    expect(reservedRes.status).toBe(404);
    expect(listSpy).not.toHaveBeenCalled();

    const unknownRes = await app.request('http://localhost/admin/api/data/storage/buckets/missing/stats', {
      headers: { 'X-FlareBase-Service-Key': 'jb_st_secret' },
    }, env as never);
    expect(unknownRes.status).toBe(404);

    const traversalRes = await app.request('http://localhost/admin/api/data/storage/buckets/uploads/objects?prefix=..%2Fsecret', {
      headers: { 'X-FlareBase-Service-Key': 'jb_st_secret' },
    }, env as never);
    expect(traversalRes.status).toBe(400);
  });

  it('redacts push tokens and returns newest-first push logs', async () => {
    const rawToken = 'fcm-super-secret-device-token-12345';
    const redacted = await redactPushToken(rawToken);
    expect(redacted).toMatch(/^sha256:[0-9a-f]{8}$/);
    expect(redacted).not.toContain(rawToken);

    const store = new Map<string, string>();
    const kv = {
      get: async (k: string) => store.get(k) ?? null,
      getJson: async () => null,
      put: async (k: string, v: string) => { store.set(k, v); },
      delete: async (k: string) => { store.delete(k); },
      list: async ({ prefix = '', limit = 1000 }: { prefix?: string; limit?: number }) => {
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
        return { keys };
      },
    };

    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_700_000_001_000);
    await storePushLog(kv, 'u1', { sentAt: '2023-11-14T22:13:21.000Z', userId: 'u1', platform: 'web', status: 'sent', title: 'first' });
    nowSpy.mockReturnValue(1_700_000_003_000);
    await storePushLog(kv, 'u1', { sentAt: '2023-11-14T22:13:23.000Z', userId: 'u1', platform: 'web', status: 'sent', title: 'latest' });
    nowSpy.mockRestore();

    const logs = await getPushLogs(kv, 'u1', 1);
    expect(logs).toHaveLength(1);
    expect(logs[0].title).toBe('latest');
  });

  it('lazily re-encrypts runtime settings decrypted via JWT_ADMIN_SECRET_OLD and fails closed on unreadable captcha in release mode', async () => {
    const oldSecret = 'old-secret-value';
    const newSecret = 'new-secret-value';
    const oldEnvelope = await encryptSettingPayload(JSON.stringify({ apiKey: 'mb-1' }), oldSecret, 'sms');
    const db = makeMockD1([
      { key: 'sms', value: oldEnvelope, encrypted: 1, updatedAt: '2026-01-01T00:00:00Z' },
      { key: 'captcha', value: 'v1:bad:payload', encrypted: 1, updatedAt: '2026-01-01T00:00:00Z' },
    ]);
    const env = { DB: db, JWT_ADMIN_SECRET: newSecret, JWT_ADMIN_SECRET_OLD: oldSecret };

    const snapshot = await hydrateRuntimeSettings(env, { force: true });
    expect(snapshot.sms).toEqual({ apiKey: 'mb-1' });
    expect(snapshot.unreadableKeys).toContain('captcha');
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].sql).toContain('UPDATE _runtime_settings');

    setConfig(defineConfig({ release: true }));
    expect(() => resolveCaptchaConfig(env as never)).toThrow(/could not be decrypted/i);
  });

  it('escapes FTS5 DDL, normalizes related booleans, handles pure-quote FTS fallback, and validates sort direction', () => {
    const ddl = generateFTS5DDL("item's", ['title', 'col"name']);
    expect(ddl).toContain('"title", "col""name"');
    expect(ddl).toContain("content='item''s'");

    expect(sqliteFtsNeedsSubstringFallback('"""')).toBe(true);

    const relatedQuery = buildSearchQuery('posts', 'hello', {
      ftsFields: ['title'],
      relatedSearch: {
        table: 'workspaces',
        localField: 'workspaceId',
        whereAll: [['active', '==', true], ['archived', 'in', [false, true]]],
      },
    } as never);
    expect(relatedQuery.params).toContain(1);
    expect(relatedQuery.params).toContain(0);
    expect(relatedQuery.params).not.toContain(true);
    expect(relatedQuery.params).not.toContain(false);

    expect(() => buildListQuery('posts', { sort: [{ field: 'title', direction: 'INVALID' as never }] })).toThrow(/Invalid sort direction/);
  });

  it('rejects non-finite analytics timestamps and clamps client timestamps', async () => {
    const appended: Array<{ timestamp: number }> = [];
    const env = {
      LOGS: {
        idFromName: () => 'logs-id',
        get: () => ({
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const raw = input instanceof Request ? await input.text() : String(init?.body ?? '{}');
            const payload = JSON.parse(raw) as { events?: Array<{ timestamp: number }> };
            appended.push(...(payload.events ?? []));
            return new Response(JSON.stringify({ ok: true }));
          },
        }),
      },
    };
    const pendingTasks: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => { pendingTasks.push(p); }),
      passThroughOnException: vi.fn(),
    } as never;
    const app = makeTestApp();
    app.route('/api/analytics', analyticsApi as never);

    const badRes = await app.fetch(new Request('http://localhost/api/analytics/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ name: 'click', timestamp: null }] }),
    }), env as never, executionCtx);
    expect(badRes.status).toBe(400);

    const before = Date.now();
    const okRes = await app.fetch(new Request('http://localhost/api/analytics/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ name: 'click', timestamp: 0 }] }),
    }), env as never, executionCtx);
    expect(okRes.status).toBe(200);
    await Promise.all(pendingTasks);
    expect(appended[0].timestamp).toBeGreaterThanOrEqual(before - 24 * 3600_000 - 1000);
  });

  it('validates CIDR suffix, finite numbers, and admin asset path normalization', () => {
    expect(isIpInCidr('10.0.0.1', '10.0.0.0/24junk')).toBe(false);
    expect(isIpInCidr('10.0.0.1', '10.0.0.0/24')).toBe(true);

    const invalidNum = validateInsert({ count: Number.POSITIVE_INFINITY }, { count: { type: 'number' } });
    expect(invalidNum.valid).toBe(false);

    expect(resolveAdminAssetPath('/admin/../../secret.txt')).toBe('/admin/secret.txt');
  });

  it('loads blockedMembers after DO eviction and preserves prior bans on subsequent block', async () => {
    setConfig(defineConfig({
      room: { access: { join: () => true, admin: () => true } },
    }));
    const persisted = new Map<string, unknown>([['__blocked_members', ['banned-1']]]);
    const actor = {
      id: { toString: () => 'room-1' },
      storage: {
        get: vi.fn(async (key: string) => persisted.get(key)),
        put: vi.fn(async (key: string, value: unknown) => { persisted.set(key, value); }),
        delete: vi.fn(async (key: string) => { persisted.delete(key); }),
        setAlarm: vi.fn(async () => {}),
      },
      getWebSockets: () => [],
      acceptWebSocket: vi.fn(),
      waitUntil: vi.fn(),
    };

    const initRuntime = () => {
      const instance = new RoomRuntime(actor as never, {} as never);
      (instance as unknown as { roomId: string }).roomId = 'lobby';
      return instance;
    };
    const ws = {
      send: vi.fn(),
      close: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: vi.fn(() => null),
      readyState: 1,
    };

    const runtime = initRuntime();
    await (runtime as unknown as {
      handleJoin: (w: unknown, m: Record<string, unknown>, msg: Record<string, unknown>) => Promise<void>;
    }).handleJoin(ws, { connectionId: 'c1', userId: 'banned-1', authenticated: true, joined: false }, {});
    expect(ws.close).toHaveBeenCalledWith(4003, 'Join denied');
    expect(ws.send).toHaveBeenCalledWith(expect.stringMatching(/blocked/i));

    const freshRuntime = initRuntime();
    (freshRuntime as unknown as { joinedConnectionIds: Set<string> }).joinedConnectionIds.add('c2');
    await (freshRuntime as unknown as {
      handleAdmin: (w: unknown, m: Record<string, unknown>, msg: Record<string, unknown>) => Promise<void>;
    }).handleAdmin(ws, { connectionId: 'c2', userId: 'admin-1', authenticated: true, joined: true }, {
      operation: 'block',
      memberId: 'banned-2',
    });
    expect(persisted.get('__blocked_members')).toEqual(['banned-1', 'banned-2']);
  });

  it('handles NaN limit and corrupt event JSON safely in LogsDO', async () => {
    const execCalls: Array<{ sql: string; params: unknown[] }> = [];
    const ctx = {
      storage: {
        setAlarm: vi.fn(async () => {}),
        sql: {
          exec(sql: string, ...params: unknown[]) {
            execCalls.push({ sql, params });
            if (sql.includes('FROM _events ')) {
              return {
                toArray: () => [{ id: 1, timestamp: Date.now(), userId: 'u1', eventName: 'x', properties: '{bad json' }],
              };
            }
            return { toArray: () => [] };
          },
        },
      },
    };
    const logsDo = new LogsDO(ctx as never, {} as never);
    const recentRes = await logsDo.fetch(new Request('http://internal/internal/logs/recent?limit=abc'));
    expect(recentRes.status).toBe(200);
    const recentCall = execCalls.find((c) => c.sql.includes('LIMIT ?'));
    expect(recentCall?.params.at(-1)).toBe(50);

    const eventsRes = await logsDo.fetch(new Request('http://internal/internal/events/query?metric=list'));
    expect(eventsRes.status).toBe(200);
    const eventsJson = await eventsRes.json() as { events: Array<{ properties: unknown }> };
    expect(eventsJson.events[0].properties).toBeNull();
  });

  it('rejects oversized signed uploads by Content-Length before multipart body parsing and consumes the grant', async () => {
    const { createSignedUploadToken, storageRoute } = await import('../routes/storage.js');
    const { isSignedUploadGrantMarker } = await import('../lib/signed-upload-grants.js');
    setConfig(defineConfig({
      release: true,
      storage: { buckets: { uploads: { access: { write: () => false } } } },
    }));
    const put = vi.fn(async (fullKey: string) => ({
      key: fullKey,
      version: '1',
      etag: '1',
      size: 0,
      uploaded: new Date(),
      checksums: {},
      httpMetadata: {},
      customMetadata: {},
      writeHttpMetadata: () => {},
    }));
    const token = await createSignedUploadToken('small.bin', 'uploads', Date.now() + 60_000, 'upload-secret', 100);
    const app = makeTestApp();
    app.route('/api/storage', storageRoute as never);

    const res = await app.request(
      `https://storage.example.test/api/storage/uploads/upload?token=${encodeURIComponent(token)}&key=small.bin`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'multipart/form-data; boundary=fake',
          'Content-Length': '5000000',
        },
        body: 'not-valid-multipart',
      },
      { JWT_USER_SECRET: 'upload-secret', STORAGE: { put } } as never,
    );
    expect(res.status).toBe(413);
    expect(put).toHaveBeenCalledTimes(1);
    expect(isSignedUploadGrantMarker(String(put.mock.calls[0]?.[0]))).toBe(true);
  });
});
