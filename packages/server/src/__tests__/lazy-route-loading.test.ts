import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

const MOCKABLE_MODULES = [
  '../lib/runtime-startup.js',
  '../routes/functions.js',
  '../routes/health.js',
  '../routes/storage.js',
  '../routes/vectorize.js',
  '../routes/push.js',
  '../routes/room.js',
  '../routes/tables.js',
  '../routes/database-live.js',
  '../routes/auth.js',
  '../routes/admin-auth.js',
  '../routes/admin.js',
  '../routes/oauth.js',
  '../routes/kv.js',
  '../routes/analytics-api.js',
] as const;

afterEach(() => {
  for (const mod of MOCKABLE_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
  vi.restoreAllMocks();
});

function createExecutionContext(): ExecutionContext {
  return {
    waitUntil(promise: Promise<unknown>) {
      void promise.catch(() => {});
    },
    passThroughOnException() {},
  } as ExecutionContext;
}

function createEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AUTH: {} as never,
    DATABASE_LIVE: {} as never,
    ROOMS: {} as never,
    STORAGE: {} as never,
    KV: {} as never,
    DB: {} as never,
    FLAREBASE_CONFIG: {},
    ...overrides,
  };
}

describe('lazy route loading', () => {
  it('loads only the matching route domain when serving /api/functions/*', async () => {
    const loaded: string[] = [];

    vi.doMock('../lib/runtime-startup.js', () => ({
      ensureServerStartup: vi.fn().mockResolvedValue(undefined),
    }));

    vi.doMock('../routes/functions.js', () => {
      loaded.push('functions');
      const functionsRoute = new Hono();
      functionsRoute.get('/ping', (c) => c.json({ pong: true }));
      return { functionsRoute };
    });

    const unrelated = [
      ['../routes/storage.js', 'storageRoute'],
      ['../routes/vectorize.js', 'vectorizeRoute'],
      ['../routes/push.js', 'pushRoute'],
      ['../routes/room.js', 'roomRoute'],
      ['../routes/tables.js', 'tablesRoute'],
      ['../routes/auth.js', 'authRoute'],
      ['../routes/admin.js', 'adminRoute'],
      ['../routes/oauth.js', 'oauthRoute'],
      ['../routes/kv.js', 'kvRoute'],
      ['../routes/analytics-api.js', 'analyticsApi'],
    ] as const;

    for (const [specifier, exportName] of unrelated) {
      vi.doMock(specifier, () => {
        loaded.push(exportName);
        return { [exportName]: new Hono() };
      });
    }

    const worker = (await import('../index.js')).default;
    const response = await worker.fetch(
      new Request('http://localhost:8787/api/functions/ping'),
      createEnv() as never,
      createExecutionContext(),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ pong: true });
    expect(loaded).toEqual(['functions']);
  });

  it('serves core routes without importing any API route domain', async () => {
    const loaded: string[] = [];

    vi.doMock('../lib/runtime-startup.js', () => ({
      ensureServerStartup: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock('../routes/health.js', () => {
      loaded.push('health');
      const healthRoute = new Hono();
      healthRoute.get('/health', (c) => c.json({ status: 'ok' }));
      return { healthRoute };
    });
    vi.doMock('../routes/functions.js', () => {
      loaded.push('functions');
      return { functionsRoute: new Hono() };
    });
    vi.doMock('../routes/admin.js', () => {
      loaded.push('admin');
      return { adminRoute: new Hono() };
    });

    const worker = (await import('../index.js')).default;
    const rootRes = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv() as never,
      createExecutionContext(),
    );
    expect(rootRes.status).toBe(404);
    expect(loaded).toEqual([]);

    const disabledAdminRes = await worker.fetch(
      new Request('http://localhost:8787/admin/api/setup/status'),
      createEnv({ FLAREBASE_ADMIN_ENABLED: 'false' }) as never,
      createExecutionContext(),
    );
    expect(disabledAdminRes.status).toBe(404);
    expect(loaded).toEqual([]);

    const healthRes = await worker.fetch(
      new Request('http://localhost:8787/api/health'),
      createEnv() as never,
      createExecutionContext(),
    );
    expect(healthRes.status).toBe(200);
    expect(loaded).toEqual(['health']);
  });

  it('dispatches overlapping prefixes to their specific domain without loading sibling routes', async () => {
    const loaded: string[] = [];

    vi.doMock('../lib/runtime-startup.js', () => ({
      ensureServerStartup: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock('../routes/auth.js', () => {
      loaded.push('auth');
      const authRoute = new Hono();
      authRoute.get('/me', (c) => c.json({ scope: 'auth' }));
      return { authRoute };
    });
    vi.doMock('../routes/admin-auth.js', () => {
      loaded.push('admin-auth');
      const adminAuthRoute = new Hono();
      adminAuthRoute.get('/users', (c) => c.json({ scope: 'admin-auth' }));
      return { adminAuthRoute };
    });
    vi.doMock('../routes/oauth.js', () => {
      loaded.push('oauth');
      const oauthRoute = new Hono();
      oauthRoute.get('/github', (c) => c.json({ scope: 'oauth' }));
      return { oauthRoute };
    });
    vi.doMock('../routes/tables.js', () => {
      loaded.push('tables');
      const tablesRoute = new Hono();
      tablesRoute.get('/tables/posts', (c) => c.json({ scope: 'tables' }));
      return { tablesRoute };
    });
    vi.doMock('../routes/database-live.js', () => {
      loaded.push('database-live');
      const databaseLiveRoute = new Hono();
      databaseLiveRoute.get('/connect-check', (c) => c.json({ scope: 'database-live' }));
      return { databaseLiveRoute };
    });

    const worker = (await import('../index.js')).default;

    const oauthRes = await worker.fetch(
      new Request('http://localhost:8787/api/auth/oauth/github'),
      createEnv() as never,
      createExecutionContext(),
    );
    expect(oauthRes.status).toBe(200);
    await expect(oauthRes.json()).resolves.toEqual({ scope: 'oauth' });
    expect(loaded).toEqual(['oauth']);

    const tablesRes = await worker.fetch(
      new Request('http://localhost:8787/api/db/tables/posts'),
      createEnv() as never,
      createExecutionContext(),
    );
    expect(tablesRes.status).toBe(200);
    await expect(tablesRes.json()).resolves.toEqual({ scope: 'tables' });
    expect(loaded).toEqual(['oauth', 'tables']);
  });

  it('builds /openapi.json lazily on demand with normalized metadata', { timeout: 20_000 }, async () => {
    vi.doMock('../lib/runtime-startup.js', () => ({
      ensureServerStartup: vi.fn().mockResolvedValue(undefined),
    }));

    const worker = (await import('../index.js')).default;
    const res = await worker.fetch(
      new Request('https://api.example.test/openapi.json'),
      createEnv() as never,
      createExecutionContext(),
    );

    expect(res.status).toBe(200);
    const spec = (await res.json()) as {
      openapi: string;
      servers?: Array<{ url: string }>;
      paths?: Record<string, unknown>;
    };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.servers?.[0]?.url).toBe('https://api.example.test');
    expect(spec.paths).toHaveProperty('/api/health');
    expect(spec.paths).toHaveProperty('/api/auth/signin');
    expect(spec.paths).toHaveProperty('/api/db/tables/{table}');
  });
});
