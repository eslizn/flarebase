import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { defineConfig, FlareBaseError } from '@flarebase/shared';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

const { mockDb, subscribeTokenMock, unsubscribeTokenMock } = vi.hoisted(() => ({
  mockDb: {
    ensureAuthSchema: vi.fn<() => Promise<void>>(),
    lookupEmail: vi.fn<(email: string) => Promise<Record<string, unknown> | null>>(),
    getUserByEmail: vi.fn<(email: string) => Promise<Record<string, unknown> | null>>(),
    getUserById: vi.fn<(id: string) => Promise<Record<string, unknown> | null>>(),
    getAdminByEmail: vi.fn<(email: string) => Promise<Record<string, unknown> | null>>(),
    updateAdminPassword: vi.fn<(id: string, hash: string) => Promise<void>>(),
    getDevicesForUser: vi.fn<(userId: string) => Promise<Array<Record<string, unknown>>>>(),
  },
  subscribeTokenMock: vi.fn(async () => ({ success: true })),
  unsubscribeTokenMock: vi.fn(async () => ({ success: true })),
}));

vi.mock('../lib/auth-db.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth-db.js')>('../lib/auth-db.js');
  return {
    ...actual,
    resolveAuthDb: () => mockDb,
  };
});

vi.mock('../lib/worker-bindings.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/worker-bindings.js')>(),
  getPushSender: vi.fn(() => ({
    send: vi.fn(),
    sendToTopic: vi.fn(),
    broadcast: vi.fn(),
    subscribeTokenToTopic: subscribeTokenMock,
    unsubscribeTokenFromTopic: unsubscribeTokenMock,
  })),
}));

import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import type { Env } from '../types.js';
import { setConfig } from '../lib/runtime-config.js';
import { handleRouteError } from '../lib/errors.js';
import { resolveAdminDataScope } from '../lib/service-key.js';
import { counter, rateLimitMiddleware, resolveRateLimitBypassScopes } from '../middleware/rate-limit.js';
import { buildListQuery } from '../lib/cloudflare/database/query-engine.js';
import { adminRoute } from '../routes/admin.js';
import { pushRoute } from '../routes/push.js';
import { authRoute } from '../routes/auth.js';
import { LogsDO } from '../durable-objects/logs-do.js';

function createExecCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

describe('Confirmed review fixes — Server security & functionality', () => {
  beforeEach(() => {
    counter.reset();
    vi.clearAllMocks();
    mockDb.ensureAuthSchema.mockResolvedValue(undefined);
    mockDb.lookupEmail.mockResolvedValue(null);
    mockDb.getUserByEmail.mockResolvedValue(null);
    mockDb.getUserById.mockResolvedValue(null);
    mockDb.getAdminByEmail.mockResolvedValue(null);
    mockDb.updateAdminPassword.mockResolvedValue(undefined);
    mockDb.getDevicesForUser.mockResolvedValue([]);
    subscribeTokenMock.mockResolvedValue({ success: true });
    unsubscribeTokenMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    setConfig({});
    counter.reset();
  });

  it('C3: maps /admin/api/data/* to domain scopes and blocks auth:admin keys from admin data & reset-password', async () => {
    expect(resolveAdminDataScope('/admin/api/data/tables/posts', 'GET')).toBe('admin:data:tables:read');
    expect(resolveAdminDataScope('/admin/api/data/tables/posts/records', 'POST')).toBe('admin:data:tables:write');
    expect(resolveAdminDataScope('/admin/api/data/menu/posts/actions/publish', 'POST')).toBe('admin:data:menu:actions:execute');
    expect(resolveAdminDataScope('/admin/api/data/schema', 'GET')).toBe('admin:data:tables:read');
    expect(resolveAdminDataScope('/admin/api/data/users', 'GET')).toBe('admin:data:users:read');
    expect(resolveAdminDataScope('/admin/api/data/cleanup-anon', 'POST')).toBe('admin:data:users:write');
    expect(resolveAdminDataScope('/admin/api/data/storage/avatars', 'GET')).toBe('admin:data:storage:read');
    expect(resolveAdminDataScope('/admin/api/data/push/tokens', 'GET')).toBe('admin:data:push:read');
    expect(resolveAdminDataScope('/admin/api/data/analytics/events', 'GET')).toBe('admin:data:observability:read');
    expect(resolveAdminDataScope('/admin/api/data/functions', 'GET')).toBe('admin:data:config:read');
    expect(resolveAdminDataScope('/admin/api/data/auth/settings', 'PUT')).toBe('admin:settings:*:write');
    expect(resolveAdminDataScope('/admin/api/data/admins', 'POST')).toBe('admin:admins:*:write');
    expect(resolveAdminDataScope('/admin/api/data/unknown', 'DELETE')).toBe('admin:control-plane:*:write');

    setConfig(defineConfig({
      database: { tables: { posts: { schema: { title: { type: 'string' } } } } },
      serviceKeys: {
        keys: [
          { kid: 'authonly', tier: 'scoped', scopes: ['auth:admin:*:*'], secretSource: 'inline', inlineSecret: 'jb_authonly_secret' },
          { kid: 'tablesread', tier: 'scoped', scopes: ['admin:data:tables:read'], secretSource: 'inline', inlineSecret: 'jb_tablesread_secret' },
          { kid: 'adminswrite', tier: 'scoped', scopes: ['admin:admins:*:write'], secretSource: 'inline', inlineSecret: 'jb_adminswrite_secret' },
        ],
      },
    }));

    const app = new OpenAPIHono<HonoEnv>();
    app.route('/admin/api', adminRoute);

    // auth:admin:*:* cannot access /admin/api/data/tables or /admin/api/internal/reset-password
    expect((await app.request('/admin/api/data/tables', { headers: { 'X-FlareBase-Service-Key': 'jb_authonly_secret' } }, {} as Env)).status).toBe(401);
    expect((await app.request('/admin/api/data/schema', { headers: { 'X-FlareBase-Service-Key': 'jb_authonly_secret' } }, {} as Env)).status).toBe(401);
    expect((await app.request('/admin/api/internal/reset-password', {
      method: 'POST',
      headers: { 'X-FlareBase-Service-Key': 'jb_authonly_secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', newPassword: 'NewPassword123!' }),
    }, {} as Env)).status).toBe(401);

    // Properly scoped keys succeed on their own domains and are rejected outside them
    expect((await app.request('/admin/api/data/tables', { headers: { 'X-FlareBase-Service-Key': 'jb_tablesread_secret' } }, {} as Env)).status).toBe(200);
    expect((await app.request('/admin/api/data/push/tokens?userId=u1', { headers: { 'X-FlareBase-Service-Key': 'jb_tablesread_secret' } }, {} as Env)).status).toBe(401);

    mockDb.getAdminByEmail.mockResolvedValue({ id: 'adm-1', email: 'admin@example.com' });
    expect((await app.request('/admin/api/internal/reset-password', {
      method: 'POST',
      headers: { 'X-FlareBase-Service-Key': 'jb_adminswrite_secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', newPassword: 'NewPassword123!' }),
    }, {} as Env)).status).toBe(200);
  });

  it('C5: enforces push.access.subscribeTopic & unsubscribeTopic and fails closed in release mode when subscribeTopic is omitted', async () => {
    const authUser = { id: 'user-push-1', role: 'user', isAnonymous: false, meta: {} };
    const makePushApp = () => {
      const app = new OpenAPIHono<HonoEnv>();
      app.use('*', async (c, next) => {
        c.set('auth', authUser);
        await next();
      });
      app.route('/api/push', pushRoute);
      return app;
    };

    mockDb.getDevicesForUser.mockResolvedValue([{ id: 'dev-1', token: 'fcm-tok-1', platform: 'web' }]);

    // release: true without subscribeTopic -> 403 on subscribe, allowed on unsubscribe (opt-out)
    setConfig(defineConfig({
      release: true,
      push: { fcm: { projectId: 'demo', serviceAccount: '{}' } },
    }));
    const releaseApp = makePushApp();
    const resSubMissing = await releaseApp.request('/api/push/topic/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'news' }),
    }, { KV: { put: vi.fn() } } as unknown as Env);
    expect(resSubMissing.status).toBe(403);
    expect(mockDb.getDevicesForUser).not.toHaveBeenCalled();

    const resUnsubOptOut = await releaseApp.request('/api/push/topic/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'news' }),
    }, { KV: { put: vi.fn() } } as unknown as Env);
    expect(resUnsubOptOut.status).toBe(200);

    // Explicit rules enforce topic checks
    mockDb.getDevicesForUser.mockClear();
    setConfig(defineConfig({
      release: true,
      push: {
        fcm: { projectId: 'demo', serviceAccount: '{}' },
        access: {
          subscribeTopic: async (_auth, { topic }) => topic === 'allowed-topic',
          unsubscribeTopic: () => { throw new Error('rule boom'); },
        },
      },
    }));
    const ruleApp = makePushApp();
    expect((await ruleApp.request('/api/push/topic/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'forbidden-topic' }),
    }, { KV: { put: vi.fn() } } as unknown as Env)).status).toBe(403);
    expect(mockDb.getDevicesForUser).not.toHaveBeenCalled();

    expect((await ruleApp.request('/api/push/topic/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'allowed-topic' }),
    }, { KV: { put: vi.fn() } } as unknown as Env)).status).toBe(200);
    expect(subscribeTokenMock).toHaveBeenCalledWith('fcm-tok-1', 'allowed-topic');

    expect((await ruleApp.request('/api/push/topic/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'allowed-topic' }),
    }, { KV: { put: vi.fn() } } as unknown as Env)).status).toBe(403);
  });

  it('C7: prevents unrelated scoped Service Keys from bypassing rate limits across domains', async () => {
    expect(resolveRateLimitBypassScopes('/api/auth/signin', 'POST')).toEqual([
      'rate-limit:*:*:bypass',
      'auth:*:*:bypass',
    ]);
    expect(resolveRateLimitBypassScopes('/api/db/tables/posts', 'GET')).toContain('db:table:posts:read');

    setConfig(defineConfig({
      release: true,
      rateLimiting: {
        db: { requests: 1, window: '60s' },
        global: { requests: 1, window: '60s' },
      },
      serviceKeys: {
        keys: [
          { kid: 'storageonly', tier: 'scoped', scopes: ['storage:bucket:avatars:read'], secretSource: 'inline', inlineSecret: 'jb_storageonly_secret' },
          { kid: 'bypass', tier: 'scoped', scopes: ['rate-limit:*:*:bypass'], secretSource: 'inline', inlineSecret: 'jb_bypass_secret' },
        ],
      },
    }));

    const app = new Hono();
    app.use('*', rateLimitMiddleware as never);
    app.get('/api/db/tables/posts', (c) => c.json({ ok: true }));

    // Storage-scoped key must not bypass db rate limiting
    const r1 = await app.fetch(new Request('http://localhost/api/db/tables/posts', {
      method: 'GET',
      headers: { 'X-FlareBase-Service-Key': 'jb_storageonly_secret', 'CF-Connecting-IP': '198.51.100.11' },
    }), {} as never);
    const r2 = await app.fetch(new Request('http://localhost/api/db/tables/posts', {
      method: 'GET',
      headers: { 'X-FlareBase-Service-Key': 'jb_storageonly_secret', 'CF-Connecting-IP': '198.51.100.11' },
    }), {} as never);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(429);

    // Explicitly granted rate-limit:*:*:bypass succeeds repeatedly
    const b1 = await app.fetch(new Request('http://localhost/api/db/tables/posts', {
      method: 'GET',
      headers: { 'X-FlareBase-Service-Key': 'jb_bypass_secret', 'CF-Connecting-IP': '198.51.100.11' },
    }), {} as never);
    expect(b1.status).toBe(200);
  });

  it('C8a/b: enforces Turnstile captcha on /signin/email-otp and 5/hr per-email limits on magic-link & password-reset', async () => {
    setConfig(defineConfig({
      release: true,
      baseUrl: 'https://localhost',
      auth: {
        emailOtp: { enabled: true },
        magicLink: { enabled: true, autoCreate: false },
      },
      captcha: {
        siteKey: '1x00000000000000000000AA',
      },
      serviceKeys: {
        keys: [
          { kid: 'authbypass', tier: 'scoped', scopes: ['auth:*:*:bypass'], secretSource: 'inline', inlineSecret: 'jb_authbypass_secret' },
        ],
      },
    }));

    const app = new OpenAPIHono<HonoEnv>();
    app.onError((err, c) => handleRouteError(err, c));
    app.route('/api/auth', authRoute);

    const env = { TURNSTILE_SECRET: 'test-turnstile-secret' } as unknown as Env;
    const ctx = createExecCtx();

    // Missing captcha token on /signin/email-otp fails closed with 403
    const otpNoCaptcha = await app.fetch(new Request('https://localhost/api/auth/signin/email-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'otp@example.com' }),
    }), env, ctx);
    expect(otpNoCaptcha.status).toBe(403);

    // Disable captcha to verify per-email rate limiting on magic-link and request-password-reset (5/hr)
    setConfig(defineConfig({
      auth: {
        magicLink: { enabled: true, autoCreate: false },
      },
      serviceKeys: {
        keys: [
          { kid: 'authbypass', tier: 'scoped', scopes: ['auth:*:*:bypass'], secretSource: 'inline', inlineSecret: 'jb_authbypass_secret' },
        ],
      },
    }));

    for (let i = 0; i < 5; i++) {
      const okMagic = await app.fetch(new Request('https://localhost/api/auth/signin/magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'victim-magic@example.com' }),
      }), {} as Env, ctx);
      expect(okMagic.status).toBe(200);
    }
    const sixthMagic = await app.fetch(new Request('https://localhost/api/auth/signin/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'victim-magic@example.com' }),
    }), {} as Env, ctx);
    expect(sixthMagic.status).toBe(429);

    // Different email succeeds, and authRateLimitBypass bypasses per-email limit
    expect((await app.fetch(new Request('https://localhost/api/auth/signin/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'other-magic@example.com' }),
    }), {} as Env, ctx)).status).toBe(200);
    expect((await app.fetch(new Request('https://localhost/api/auth/signin/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': 'jb_authbypass_secret' },
      body: JSON.stringify({ email: 'victim-magic@example.com' }),
    }), {} as Env, ctx)).status).toBe(200);

    for (let i = 0; i < 5; i++) {
      const okReset = await app.fetch(new Request('https://localhost/api/auth/request-password-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'victim-reset@example.com' }),
      }), {} as Env, ctx);
      expect(okReset.status).toBe(200);
    }
    const sixthReset = await app.fetch(new Request('https://localhost/api/auth/request-password-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'victim-reset@example.com' }),
    }), {} as Env, ctx);
    expect(sixthReset.status).toBe(429);
  });

  it('C9.2: handleRouteError formats SyntaxError, FlareBaseError, HTTPException, and generic errors consistently', async () => {
    const app = new Hono<HonoEnv>();
    app.onError((err, c) => handleRouteError(err, c, {
      beforeResponse: (ctx) => ctx.header('Cache-Control', 'no-store'),
      fallbackMessage: 'Safe fallback message',
    }));
    app.get('/syntax', () => { throw new SyntaxError('bad json'); });
    app.get('/domain', () => { throw new FlareBaseError(409, 'Conflict here', undefined, 'conflict-slug'); });
    app.get('/http', () => { throw new HTTPException(418, { message: 'Teapot' }); });
    app.get('/boom', () => { throw new Error('secret stack trace'); });

    const r1 = await app.request('/syntax');
    expect(r1.status).toBe(400);
    expect(r1.headers.get('cache-control')).toBe('no-store');

    const r2 = await app.request('/domain');
    expect(r2.status).toBe(409);
    await expect(r2.json()).resolves.toMatchObject({ code: 409, message: 'Conflict here', slug: 'conflict-slug' });

    const r3 = await app.request('/http');
    expect(r3.status).toBe(418);
    await expect(r3.json()).resolves.toEqual({ code: 418, message: 'Teapot' });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r4 = await app.request('/boom');
      expect(r4.status).toBe(500);
      await expect(r4.json()).resolves.toEqual({ code: 500, message: 'Safe fallback message' });
    } finally {
      errSpy.mockRestore();
    }
  });

  it('C9.5: supports exact event query and excludes auth system events when type=custom across admin & LogsDO', async () => {
    const requestedUrls: URL[] = [];
    setConfig(defineConfig({
      serviceKeys: {
        keys: [{ kid: 'obsread', tier: 'scoped', scopes: ['admin:data:observability:read'], secretSource: 'inline', inlineSecret: 'jb_obsread_secret' }],
      },
    }));

    const logsBinding = {
      idFromName: () => 'logs-singleton',
      get: () => ({
        fetch: vi.fn(async (req: Request) => {
          requestedUrls.push(new URL(req.url));
          return new Response(JSON.stringify({ events: [], hasMore: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }),
      }),
    };

    const app = new OpenAPIHono<HonoEnv>();
    app.route('/admin/api', adminRoute);

    const env = { LOGS: logsBinding } as unknown as Env;
    expect((await app.request('/admin/api/data/analytics/events?type=custom', {
      headers: { 'X-FlareBase-Service-Key': 'jb_obsread_secret' },
    }, env)).status).toBe(200);
    expect(requestedUrls[0]?.searchParams.get('excludeEvents')).toBe('signup,signin,signout,password_reset,oauth');
    expect(requestedUrls[0]?.searchParams.get('event')).toBeNull();

    expect((await app.request('/admin/api/data/analytics/events?type=custom&event=purchase', {
      headers: { 'X-FlareBase-Service-Key': 'jb_obsread_secret' },
    }, env)).status).toBe(200);
    expect(requestedUrls[1]?.searchParams.get('event')).toBe('purchase');
    expect(requestedUrls[1]?.searchParams.get('excludeEvents')).toBeNull();

    // Verify LogsDO emits NOT IN clauses across all 4 metrics (list, count, timeSeries, topEvents)
    const sqlCalls: Array<{ sql: string; params: unknown[] }> = [];
    const logsDo = Object.create(LogsDO.prototype) as InstanceType<typeof LogsDO>;
    Object.assign(logsDo, {
      initialized: true,
      ctx: {
        storage: {
          sql: {
            exec: vi.fn((sql: string, ...params: unknown[]) => {
              sqlCalls.push({ sql, params });
              return { toArray: () => [] };
            }),
          },
        },
      },
    });

    for (const metric of ['list', 'count', 'timeSeries', 'topEvents']) {
      const res = await logsDo.fetch(
        new Request(`https://internal/internal/events/query?metric=${metric}&excludeEvents=signup,signin`),
      );
      expect(res.status).toBe(200);
    }
    expect(sqlCalls).toHaveLength(4);
    for (const call of sqlCalls) {
      expect(call.sql).toContain('eventName NOT IN (?, ?)');
      expect(call.params).toContain('signup');
      expect(call.params).toContain('signin');
    }
  });

  it('C9.8: masks push tokens on /admin/api/data/push/tokens while preserving raw tokens on /api/push/tokens', async () => {
    setConfig(defineConfig({
      serviceKeys: {
        keys: [{ kid: 'root', tier: 'root', scopes: ['*'], secretSource: 'inline', inlineSecret: 'sk-root' }],
      },
    }));

    mockDb.getDevicesForUser.mockResolvedValue([
      { id: 'd1', userId: 'u-1', token: 'fcm-device-token-1234567890', platform: 'web' },
      { id: 'd2', userId: 'u-1', token: 'short-tok', platform: 'ios' },
    ]);

    const app = new OpenAPIHono<HonoEnv>();
    app.route('/admin/api', adminRoute);
    app.route('/api/push', pushRoute);

    const adminRes = await app.request('/admin/api/data/push/tokens?userId=u-1', {
      headers: { 'X-FlareBase-Service-Key': 'sk-root' },
    }, {} as Env);
    expect(adminRes.status).toBe(200);
    await expect(adminRes.json()).resolves.toEqual({
      items: [
        { id: 'd1', userId: 'u-1', token: 'fcm-de...7890', platform: 'web' },
        { id: 'd2', userId: 'u-1', token: '****', platform: 'ios' },
      ],
    });

    const pushRes = await app.request('/api/push/tokens?userId=u-1', {
      headers: { 'X-FlareBase-Service-Key': 'sk-root' },
    }, {} as Env);
    expect(pushRes.status).toBe(200);
    await expect(pushRes.json()).resolves.toEqual({
      items: [
        { id: 'd1', userId: 'u-1', token: 'fcm-device-token-1234567890', platform: 'web' },
        { id: 'd2', userId: 'u-1', token: 'short-tok', platform: 'ios' },
      ],
    });
  });

  it('C9.10: query-engine buildLimitClause uses logical limit for OFFSET while fetching limit + 1 when lookahead is true', () => {
    const offsetQuery = buildListQuery('posts', {
      pagination: { page: 2, perPage: 10, lookahead: true },
    });
    expect(offsetQuery.sql).toContain('LIMIT ? OFFSET ?');
    expect(offsetQuery.params).toEqual([11, 10]);

    const cursorQuery = buildListQuery('posts', {
      pagination: { after: 'row-10', limit: 10, lookahead: true },
    });
    expect(cursorQuery.sql).toContain('LIMIT ?');
    expect(cursorQuery.params).toEqual(['row-10', 11]);
  });
});
