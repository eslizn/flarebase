import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlareBaseError, defineConfig, type TableConfig } from '@flarebase/shared';
import { setConfig } from '../lib/runtime-config.js';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import type { Env } from '../types.js';
import {
  buildBreakdownSQL,
  buildOverviewSQL,
  buildTimeSeriesSQL,
  buildTopEndpointsSQL,
  escapeSql,
} from '../lib/cloudflare/analytics-sql.js';
import { CloudflareLogsQueue } from '../lib/cloudflare/analytics-log-queue.js';
import { clearFcmAccessTokenCache, createPushProvider } from '../lib/cloudflare/push-provider.js';
import { generateCreateTableDDL } from '../lib/cloudflare/database/schema.js';
import { resolveFrontendAssetPath } from '../lib/frontend-assets.js';
import {
  buildFunctionPushProxy,
  clearFunctionRegistry,
  matchRoute,
  rebuildCompiledRoutes,
  registerFunction,
} from '../lib/functions.js';
import { analyticsApi } from '../routes/analytics-api.js';
import { pushRoute } from '../routes/push.js';
import { partTrackingPartKey, storageRoute } from '../routes/storage.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

function makeExecCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    async flush() {
      await Promise.allSettled(pending);
    },
  } as unknown as ExecutionContext & { flush: () => Promise<void> };
}

function createTestApp() {
  const app = new OpenAPIHono<HonoEnv>();
  app.onError((err, c) => {
    if (err instanceof FlareBaseError) {
      return c.json(
        err.toJSON(),
        err.status as 400 | 401 | 403 | 404 | 409 | 412 | 413 | 500,
      );
    }
    return c.json({ code: 500, message: err.message }, 500);
  });
  return app;
}

describe('Wave 3 Data, Realtime, Storage, Push & Functions fixes', () => {
  afterEach(() => {
    setConfig({});
    clearFunctionRegistry();
    clearFcmAccessTokenCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('escapes backslashes while doubling single quotes and applies excludeCategory across analytics SQL builders', () => {
    expect(escapeSql("cat\\' OR 1=1")).toBe("cat\\\\'' OR 1=1");

    const params = { range: '24h', metric: 'timeSeries', excludeCategory: 'auth' };
    expect(buildOverviewSQL(params).join('\n')).toContain("AND blob5 != 'auth'");
    expect(buildTimeSeriesSQL(params)).toContain("AND blob5 != 'auth'");
    expect(buildBreakdownSQL(params)).toContain("AND blob5 != 'auth'");
    expect(buildTopEndpointsSQL(params)).toContain("AND blob5 != 'auth'");
  });

  it('rejects invalid analytics category/excludeCategory parameters with 400', async () => {
    const app = createTestApp();
    app.route('/api/analytics', analyticsApi);

    setConfig(defineConfig({
      serviceKeys: {
        keys: [
          {
            kid: 'root',
            tier: 'root',
            scopes: ['*'],
            secretSource: 'inline',
            inlineSecret: 'sk-root',
          },
        ],
      },
    }));

    const res = await app.fetch(
      new Request('https://example.test/api/analytics/query?category=auth%5C%27', {
        headers: { 'X-FlareBase-Service-Key': 'sk-root' },
      }),
      {} as Env,
      makeExecCtx(),
    );
    expect(res.status).toBe(400);
  });

  it('flushes CloudflareLogsQueue immediately without 100ms timer delay when flushDelayMs is 0', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    const ctx = makeExecCtx();
    const queue = new CloudflareLogsQueue({ fetch: fetchMock }, ctx, 0);

    queue.write({
      method: 'GET',
      path: '/health',
      status: 200,
      duration: 2,
      timestamp: Date.now(),
    });
    await ctx.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('excludes /api and /internal paths from SPA frontend asset resolution', () => {
    const opts = { method: 'GET', accept: 'text/html', mountPath: '/', spaFallback: true };
    expect(resolveFrontendAssetPath('/api/health', opts)).toBeNull();
    expect(resolveFrontendAssetPath('/api', opts)).toBeNull();
    expect(resolveFrontendAssetPath('/internal/rooms', opts)).toBeNull();
    expect(resolveFrontendAssetPath('/dashboard/users', opts)).toBe('/index.html');
  });

  it('serializes JSON object/array column defaults into valid SQLite DDL', () => {
    const table: TableConfig = {
      schema: {
        settings: { type: 'json', default: { theme: 'dark', count: 1 } },
      },
    };
    const sql = generateCreateTableDDL('profiles', table);
    expect(sql).not.toContain('[object Object]');
    expect(sql).toContain('\'{"theme":"dark","count":1}\'');
  });

  it('ranks static function segments over :param routes and preserves %25 in route params', async () => {
    registerFunction('users/profile', {
      trigger: { type: 'http', method: 'GET', path: '/users/profile' },
      handler: async () => new Response('profile'),
    });
    registerFunction('users/:id', {
      trigger: { type: 'http', method: 'GET', path: '/users/:id' },
      handler: async () => new Response('user'),
    });
    rebuildCompiledRoutes();

    const staticMatch = matchRoute('users/profile', 'GET');
    expect(staticMatch?.route.name).toBe('users/profile');

    const pctMatch = matchRoute('users/100%25', 'GET', { decodeParams: false });
    expect(pctMatch?.params.id).toBe('100%25');
  });

  it('validates FCM topic syntax and normalizes throwing push beforeSend hooks to 403', async () => {
    setConfig(defineConfig({
      serviceKeys: {
        keys: [
          {
            kid: 'root',
            tier: 'root',
            scopes: ['*'],
            secretSource: 'inline',
            inlineSecret: 'sk-root',
          },
        ],
      },
      push: {
        fcm: {
          projectId: 'proj-1',
          serviceAccount: JSON.stringify({ client_email: 'sa@test.example', private_key: 'mock' }),
          endpoints: {
            oauth2TokenUrl: 'https://fcm.mock.test/token',
            fcmSendUrl: 'https://fcm.mock.test/send',
          },
        },
        handlers: {
          hooks: {
            beforeSend: () => {
              throw new Error('Blocked by policy');
            },
          },
        },
      },
    }));

    const app = createTestApp();
    app.use('*', async (c, next) => {
      c.set('auth', { id: 'user-1', role: 'user', isAnonymous: false, meta: {} });
      await next();
    });
    app.route('/api/push', pushRoute);

    const env = { MOCK_FCM_BASE_URL: 'https://fcm.mock.test' } as unknown as Env;

    const badTopicRes = await app.fetch(
      new Request('https://example.test/api/push/topic/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: 'bad topic with spaces' }),
      }),
      env,
      makeExecCtx(),
    );
    expect(badTopicRes.status).toBe(400);

    const hookRejectedRes = await app.fetch(
      new Request('https://example.test/api/push/send-to-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-FlareBase-Service-Key': 'sk-root',
        },
        body: JSON.stringify({
          token: 'fcm-tok-1',
          payload: { title: 'Hi', body: 'Test' },
        }),
      }),
      env,
      makeExecCtx(),
    );
    expect(hookRejectedRes.status).toBe(403);
    expect(await hookRejectedRes.json()).toMatchObject({ slug: 'hook-rejected' });
  });

  it('shares FCM OAuth2 access tokens across FcmProvider instances until cache clear', async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    ) as CryptoKeyPair;
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey) as ArrayBuffer;
    const b64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
    const pem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
    const sa = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: pem });

    let tokenRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://oauth.mock.test/token') {
        tokenRequests++;
        return new Response(JSON.stringify({ access_token: `tok-${tokenRequests}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ name: 'msg-1' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const config = {
      fcm: {
        projectId: 'proj-cache',
        serviceAccount: sa,
        endpoints: {
          oauth2TokenUrl: 'https://oauth.mock.test/token',
          fcmSendUrl: 'https://fcm.mock.test/v1/projects/proj-cache/messages:send',
        },
      },
    };

    const p1 = createPushProvider(config);
    const p2 = createPushProvider(config);
    await p1!.send({ token: 't1', platform: 'web', payload: { body: 'hello' } });
    await p2!.send({ token: 't2', platform: 'web', payload: { body: 'world' } });
    expect(tokenRequests).toBe(1);

    clearFcmAccessTokenCache();
    const p3 = createPushProvider(config);
    await p3!.send({ token: 't3', platform: 'web', payload: { body: 'fresh' } });
    expect(tokenRequests).toBe(2);
  });

  it('executes buildFunctionPushProxy in-process when env is provided without workerUrl', async () => {
    setConfig(defineConfig({
      push: {
        fcm: { projectId: 'proj-inproc' },
      },
    }));

    const rows = [
      {
        deviceId: 'dev-1',
        token: 'secret-fcm-token',
        platform: 'web',
        updatedAt: '2026-01-01T00:00:00.000Z',
        deviceInfo: null,
        metadata: null,
      },
    ];
    const d1Stmt = {
      bind: vi.fn(() => d1Stmt),
      all: vi.fn(async () => ({ results: rows })),
      first: vi.fn(async () => null),
      run: vi.fn(async () => ({ meta: {} })),
    };
    const env = {
      DB: {
        prepare: vi.fn(() => d1Stmt),
        exec: vi.fn(async () => ({ count: 0, duration: 0 })),
        batch: vi.fn(async () => []),
      },
    } as unknown as Env;

    const proxy = buildFunctionPushProxy(undefined, undefined, env, makeExecCtx());
    const tokens = await proxy.getTokens('user-1');
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toEqual({
      deviceId: 'dev-1',
      platform: 'web',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(tokens[0]).not.toHaveProperty('token');
  });

  it('protects storage customMetadata.uploadedBy, tracks multipart parts without overwrites, and caps list offset', async () => {
    setConfig(defineConfig({
      storage: {
        buckets: {
          files: {
            access: {
              read: () => true,
              write: (_auth, file) => file?.contentType !== 'application/x-blocked',
            },
          },
        },
      },
    }));

    const app = createTestApp();
    app.use('*', async (c, next) => {
      c.set('auth', { id: 'real-user', role: 'user', isAnonymous: false, meta: {} });
      await next();
    });
    app.route('/api/storage', storageRoute);

    const kvMap = new Map<string, string>();
    const env = {
      STORAGE: {
        head: vi.fn(async () => ({
          key: 'files/doc.txt',
          size: 4,
          etag: 'etag-1',
          uploaded: new Date('2026-01-01T00:00:00.000Z'),
          httpMetadata: { contentType: 'text/plain' },
          customMetadata: { uploadedBy: 'original-owner' },
        })),
        get: vi.fn(async () => ({
          key: 'files/doc.txt',
          size: 4,
          etag: 'etag-1',
          uploaded: new Date('2026-01-01T00:00:00.000Z'),
          httpMetadata: { contentType: 'text/plain' },
          customMetadata: { uploadedBy: 'original-owner' },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              controller.close();
            },
          }),
        })),
        put: vi.fn(async () => null),
        resumeMultipartUpload: vi.fn((_k: string, uploadId: string) => ({
          uploadId,
          uploadPart: vi.fn(async (partNumber: number) => ({
            partNumber,
            etag: `etag-p${partNumber}`,
          })),
        })),
        list: vi.fn(async () => ({ objects: [], truncated: false })),
      },
      KV: {
        get: vi.fn(async (key: string, type?: string) => {
          const raw = kvMap.get(key);
          if (raw == null) return null;
          return type === 'json' ? JSON.parse(raw) : raw;
        }),
        put: vi.fn(async (key: string, val: string) => {
          kvMap.set(key, val);
        }),
        delete: vi.fn(async (key: string) => {
          kvMap.delete(key);
        }),
        list: vi.fn(async (opts?: { prefix?: string }) => ({
          keys: Array.from(kvMap.keys())
            .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
            .map((name) => ({ name })),
          list_complete: true,
        })),
      },
    } as unknown as Env;

    const blockedMetaRes = await app.fetch(
      new Request('https://example.test/api/storage/files/doc.txt/metadata', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentType: 'application/x-blocked' }),
      }),
      env,
      makeExecCtx(),
    );
    expect(blockedMetaRes.status).toBe(403);

    const conflictMetaRes = await app.fetch(
      new Request('https://example.test/api/storage/files/doc.txt/metadata', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customMetadata: { uploadedBy: 'forged', label: 'ok' } }),
      }),
      env,
      makeExecCtx(),
    );
    expect(conflictMetaRes.status).toBe(409);

    const badOffsetRes = await app.fetch(
      new Request('https://example.test/api/storage/files?offset=10001'),
      env,
      makeExecCtx(),
    );
    expect(badOffsetRes.status).toBe(400);

    await Promise.all([
      app.fetch(
        new Request('https://example.test/api/storage/files/multipart/upload-part?uploadId=up-1&partNumber=1&key=big.bin', {
          method: 'POST',
          headers: { 'Content-Length': '5' },
          body: 'hello',
        }),
        env,
        makeExecCtx(),
      ),
      app.fetch(
        new Request('https://example.test/api/storage/files/multipart/upload-part?uploadId=up-1&partNumber=2&key=big.bin', {
          method: 'POST',
          headers: { 'Content-Length': '5' },
          body: 'world',
        }),
        env,
        makeExecCtx(),
      ),
    ]);
    expect(kvMap.has(partTrackingPartKey('files', 'big.bin', 'up-1', 1))).toBe(true);
    expect(kvMap.has(partTrackingPartKey('files', 'big.bin', 'up-1', 2))).toBe(true);

    const partsRes = await app.fetch(
      new Request('https://example.test/api/storage/files/uploads/up-1/parts?key=big.bin'),
      env,
      makeExecCtx(),
    );
    expect(partsRes.status).toBe(200);
    expect(await partsRes.json()).toEqual({
      uploadId: 'up-1',
      key: 'big.bin',
      parts: [
        { partNumber: 1, etag: 'etag-p1', size: 5 },
        { partNumber: 2, etag: 'etag-p2', size: 5 },
      ],
    });
  });

  it('rejects unjoined authenticated sockets from sending room actions and validates LogsDO events params', async () => {
    const { RoomRuntimeBase } = await import('../durable-objects/room-runtime-base.js');
    const sent: string[] = [];
    const meta = {
      authenticated: true,
      joined: false,
      userId: 'user-1',
      connectionId: 'c1',
      sessionAuthority: 'tokenless-anonymous',
    };
    const ws = {
      send: (data: string) => sent.push(data),
      close: vi.fn(),
      deserializeAttachment: () => meta,
    } as unknown as WebSocket;
    const room = Object.create(RoomRuntimeBase.prototype) as unknown as {
      _metaCache: WeakMap<WebSocket, Record<string, unknown>>;
      handleSend(socket: WebSocket, m: Record<string, unknown>, msg: Record<string, unknown>): Promise<void>;
    };
    room._metaCache = new WeakMap([[ws, meta]]);
    await room.handleSend(ws, meta, { type: 'send', actionType: 'ping', requestId: 'req-1' });
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'action_error',
      message: 'Join the room before sending actions',
      requestId: 'req-1',
    });

    const { LogsDO } = await import('../durable-objects/logs-do.js');
    const logsDo = Object.create(LogsDO.prototype) as InstanceType<typeof LogsDO>;
    Object.assign(logsDo, {
      initialized: true,
      ctx: { storage: { sql: { exec: vi.fn(() => ({ toArray: () => [] })) } } },
    });
    const badLimit = await logsDo.fetch(new Request('https://internal/internal/events/query?limit=abc'));
    expect(badLimit.status).toBe(400);
    const badCursor = await logsDo.fetch(new Request('https://internal/internal/events/query?cursor=-5'));
    expect(badCursor.status).toBe(400);
  });
});
