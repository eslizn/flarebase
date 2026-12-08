import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

afterEach(() => {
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
  const logsBinding = {
    idFromName: vi.fn((name: string) => ({ toString: () => name })),
    get: vi.fn(() => ({
      fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    })),
  };

  return {
    DATABASE: {} as never,
    AUTH: {} as never,
    DATABASE_LIVE: {} as never,
    ROOMS: {} as never,
    LOGS: logsBinding as never,
    STORAGE: {} as never,
    KV: {} as never,
    DB: {} as never,
    FLAREBASE_CONFIG: {},
    ...overrides,
  };
}

async function loadWorker() {
  vi.doMock('../lib/runtime-startup.js', () => ({
    ensureServerStartup: vi.fn().mockResolvedValue(undefined),
  }));

  const mod = await import('../index.js');
  return mod.default;
}

describe('frontend routing', () => {
  it('returns 404 on root by default without exposing /openapi.json or /admin hints', async () => {
    const worker = await loadWorker();
    const env = createEnv({ ADMIN_ORIGIN: 'https://admin.example.test' }) as never;

    const root = await worker.fetch(new Request('http://localhost:8787/'), env, createExecutionContext());
    expect(root.status).toBe(404);
    expect(root.headers.has('location')).toBe(false);
    await expect(root.json()).resolves.toMatchObject({
      code: 404,
      message: "Path '/' was not found on this FlareBase server.",
    });

    const admin = await worker.fetch(new Request('http://localhost:8787/admin'), env, createExecutionContext());
    expect(admin.status).toBe(302);
    expect(admin.headers.get('location')).toBe('https://admin.example.test/');
  });

  it('serves the frontend root when a root-mounted bundle is configured', async () => {
    const assetsFetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      return new Response(`asset:${pathname}`, { status: 200 });
    });
    const worker = await loadWorker();

    const response = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv({
        FLAREBASE_CONFIG: {
          frontend: {
            directory: './web/dist',
            spaFallback: true,
            headers: {
              'Content-Security-Policy': "default-src 'self'",
              'X-Frame-Options': 'DENY',
            },
          },
        },
        ASSETS: { fetch: assetsFetch },
      }) as never,
      createExecutionContext(),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('asset:/index.html');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'self'");
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(assetsFetch).toHaveBeenCalledTimes(1);
  });

  it('follows same-origin asset redirects for canonical frontend index routes', async () => {
    const assetPaths: string[] = [];
    const assetsFetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      assetPaths.push(pathname);

      if (pathname === '/index.html') {
        return new Response(null, {
          status: 307,
          headers: { location: '/' },
        });
      }

      return new Response('asset:/', { status: 200 });
    });
    const worker = await loadWorker();

    const response = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv({
        FLAREBASE_CONFIG: {
          frontend: {
            directory: './web/dist',
            spaFallback: true,
          },
        },
        ASSETS: { fetch: assetsFetch },
      }) as never,
      createExecutionContext(),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('asset:/');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(assetPaths).toEqual(['/index.html', '/']);
  });

  it('applies SPA fallback only to HTML navigation routes', { timeout: 15_000 }, async () => {
    const assetPaths: string[] = [];
    const assetsFetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      assetPaths.push(pathname);
      return pathname === '/index.html'
        ? new Response('frontend-index', { status: 200 })
        : new Response('missing', { status: 404 });
    });
    const worker = await loadWorker();

    const htmlNavigation = await worker.fetch(
      new Request('http://localhost:8787/dashboard/settings', {
        headers: { accept: 'text/html,application/xhtml+xml' },
      }),
      createEnv({
        FLAREBASE_CONFIG: {
          frontend: {
            directory: './web/dist',
            spaFallback: true,
          },
        },
        ASSETS: { fetch: assetsFetch },
      }) as never,
      createExecutionContext(),
    );
    const missingAsset = await worker.fetch(
      new Request('http://localhost:8787/assets/missing.js', {
        headers: { accept: 'text/html,application/xhtml+xml' },
      }),
      createEnv({
        FLAREBASE_CONFIG: {
          frontend: {
            directory: './web/dist',
            spaFallback: true,
          },
        },
        ASSETS: { fetch: assetsFetch },
      }) as never,
      createExecutionContext(),
    );

    expect(await htmlNavigation.text()).toBe('frontend-index');
    expect(htmlNavigation.status).toBe(200);
    expect(missingAsset.status).toBe(404);
    expect(assetPaths).toEqual(['/index.html', '/assets/missing.js']);
  });

  it('respects custom mount paths and leaves API routes and default root 404 intact', async () => {
    const assetsFetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      return new Response(`asset:${pathname}`, { status: 200 });
    });
    const worker = await loadWorker();
    const env = createEnv({
      FLAREBASE_CONFIG: {
        frontend: {
          directory: './web/dist',
          mountPath: '/app',
          spaFallback: true,
        },
      },
      ASSETS: { fetch: assetsFetch },
    }) as never;

    const mounted = await worker.fetch(
      new Request('http://localhost:8787/app/dashboard', {
        headers: { accept: 'text/html' },
      }),
      env,
      createExecutionContext(),
    );
    const api = await worker.fetch(
      new Request('http://localhost:8787/api/health'),
      env,
      createExecutionContext(),
    );
    const root = await worker.fetch(new Request('http://localhost:8787/'), env, createExecutionContext());

    expect(await mounted.text()).toBe('asset:/app/index.html');
    expect(api.status).toBe(200);
    expect(root.status).toBe(404);
    expect(root.headers.has('location')).toBe(false);
    expect(assetsFetch).toHaveBeenCalledTimes(1);
  });

  it('serves frontend and admin assets without charging the API global binding', async () => {
    const assetsFetch = vi.fn(async (request: Request) => (
      new Response(`asset:${new URL(request.url).pathname}`, { status: 200 })
    ));
    const globalBindingLimit = vi.fn().mockResolvedValue({ success: false });
    const worker = await loadWorker();
    const env = createEnv({
      FLAREBASE_CONFIG: {
        release: true,
        frontend: {
          directory: './web/dist',
          spaFallback: true,
        },
        rateLimiting: {
          global: { requests: 100, window: '60s' },
        },
      },
      ASSETS: { fetch: assetsFetch },
      GLOBAL_RATE_LIMITER: { limit: globalBindingLimit },
    }) as never;

    for (const path of [
      '/',
      '/assets/app-abc123def456.js',
      '/manifest.webmanifest',
      '/mark-128.png',
      '/admin',
    ]) {
      const response = await worker.fetch(
        new Request(`http://localhost:8787${path}`, {
          headers: { accept: 'text/html', 'cf-connecting-ip': '198.51.100.20' },
        }),
        env,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
    }
    expect(globalBindingLimit).not.toHaveBeenCalled();

    const api = await worker.fetch(
      new Request('http://localhost:8787/api/health', {
        headers: { 'cf-connecting-ip': '198.51.100.20' },
      }),
      env,
      createExecutionContext(),
    );
    expect(api.status).toBe(429);
    expect(globalBindingLimit).toHaveBeenCalledTimes(1);
  });

  it('supports custom homepage html, text, json, redirect, handler, HEAD, and headers ahead of frontend', async () => {
    const assetsFetch = vi.fn(async () => new Response('frontend-asset', { status: 200 }));
    const worker = await loadWorker();

    const htmlRes = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv({
        FLAREBASE_CONFIG: {
          frontend: { directory: './web/dist', spaFallback: true },
          homepage: { html: '<h1>Custom</h1>', headers: { 'x-custom': 'yes' } },
        },
        ASSETS: { fetch: assetsFetch },
      }) as never,
      createExecutionContext(),
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    expect(htmlRes.headers.get('x-custom')).toBe('yes');
    expect(await htmlRes.text()).toBe('<h1>Custom</h1>');
    expect(assetsFetch).not.toHaveBeenCalled();

    const headRes = await worker.fetch(
      new Request('http://localhost:8787/', { method: 'HEAD' }),
      createEnv({ FLAREBASE_CONFIG: { homepage: { text: 'hello', status: 201 } } }) as never,
      createExecutionContext(),
    );
    expect(headRes.status).toBe(201);
    expect(headRes.headers.get('content-type')).toContain('text/plain');
    expect(await headRes.text()).toBe('');

    const jsonRes = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv({ FLAREBASE_CONFIG: { homepage: { json: { service: 'clicker', ok: true } } } }) as never,
      createExecutionContext(),
    );
    expect(jsonRes.status).toBe(200);
    await expect(jsonRes.json()).resolves.toEqual({ service: 'clicker', ok: true });

    const redirectRes = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv({ FLAREBASE_CONFIG: { homepage: { redirect: '/app', status: 301 } } }) as never,
      createExecutionContext(),
    );
    expect(redirectRes.status).toBe(301);
    expect(redirectRes.headers.get('location')).toBe('http://localhost:8787/app');

    const shorthandRes = await worker.fetch(
      new Request('http://localhost:8787/', { headers: { 'x-probe': 'abc' } }),
      createEnv({
        FLAREBASE_CONFIG: {
          homepage: ({ request }: { request: Request }) => ({ echo: request.headers.get('x-probe') }),
        },
      }) as never,
      createExecutionContext(),
    );
    expect(shorthandRes.status).toBe(200);
    await expect(shorthandRes.json()).resolves.toEqual({ echo: 'abc' });

    const objectHandlerRes = await worker.fetch(
      new Request('http://localhost:8787/'),
      createEnv({
        FLAREBASE_CONFIG: {
          homepage: {
            status: 202,
            headers: { 'x-hp': '1' },
            handler: () => new Response('accepted', { status: 200 }),
          },
        },
      }) as never,
      createExecutionContext(),
    );
    expect(objectHandlerRes.status).toBe(202);
    expect(objectHandlerRes.headers.get('x-hp')).toBe('1');
    expect(await objectHandlerRes.text()).toBe('accepted');
  });

  it('returns 404 across admin routes, hides admin OpenAPI paths, and stops rate-limit exemptions when disabled', async () => {
    const assetsFetch = vi.fn(async (request: Request) => (
      new Response(`asset:${new URL(request.url).pathname}`, { status: 200 })
    ));
    const worker = await loadWorker();
    const disabledWithoutThrottle = createEnv({
      ADMIN_ORIGIN: 'https://admin.example.test',
      FLAREBASE_ADMIN_ENABLED: 'false',
      ASSETS: { fetch: assetsFetch },
      FLAREBASE_CONFIG: {
        release: true,
        rateLimiting: { global: { requests: 100, window: '60s' } },
      },
      GLOBAL_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    }) as never;

    for (const path of ['/admin', '/admin/login', '/admin/api/setup/status', '/_app/app.js', '/favicon.ico', '/favicon.svg']) {
      const response = await worker.fetch(
        new Request(`http://localhost:8787${path}`, { headers: { 'cf-connecting-ip': '198.51.100.21' } }),
        disabledWithoutThrottle,
        createExecutionContext(),
      );
      expect(response.status).toBe(404);
      expect(response.headers.has('location')).toBe(false);
    }
    expect(assetsFetch).not.toHaveBeenCalled();

    const globalBindingLimit = vi.fn().mockResolvedValue({ success: false });
    const throttledDisabledEnv = createEnv({
      ADMIN_ORIGIN: 'https://admin.example.test',
      FLAREBASE_ADMIN_ENABLED: 'false',
      ASSETS: { fetch: assetsFetch },
      FLAREBASE_CONFIG: {
        release: true,
        rateLimiting: { global: { requests: 100, window: '60s' } },
      },
      GLOBAL_RATE_LIMITER: { limit: globalBindingLimit },
    }) as never;
    const throttledRes = await worker.fetch(
      new Request('http://localhost:8787/admin', { headers: { 'cf-connecting-ip': '198.51.100.21' } }),
      throttledDisabledEnv,
      createExecutionContext(),
    );
    expect(throttledRes.status).toBe(429);
    expect(globalBindingLimit).toHaveBeenCalled();

    const specRes = await worker.fetch(
      new Request('http://localhost:8787/openapi.json', {
        headers: { 'cf-connecting-ip': '198.51.100.22' },
      }),
      createEnv({
        FLAREBASE_ADMIN_ENABLED: 'false',
        ASSETS: { fetch: assetsFetch },
      }) as never,
      createExecutionContext(),
    );
    expect(specRes.status).toBe(200);
    const spec = await specRes.json<{ paths?: Record<string, unknown>; components?: { securitySchemes?: Record<string, unknown> } }>();
    expect(Object.keys(spec.paths ?? {}).some((p) => p.startsWith('/admin/api/'))).toBe(false);
    expect(spec.components?.securitySchemes?.adminBearerAuth).toBeUndefined();

    // config.admin.enabled = false disables admin, and FLAREBASE_ADMIN_ENABLED = 'true' overrides it.
    const disabledByConfig = await worker.fetch(
      new Request('http://localhost:8787/admin'),
      createEnv({
        ASSETS: { fetch: assetsFetch },
        FLAREBASE_CONFIG: { admin: { enabled: false } },
      }) as never,
      createExecutionContext(),
    );
    expect(disabledByConfig.status).toBe(404);

    const enabledByEnvOverride = await worker.fetch(
      new Request('http://localhost:8787/admin'),
      createEnv({
        FLAREBASE_ADMIN_ENABLED: 'true',
        ASSETS: { fetch: assetsFetch },
        FLAREBASE_CONFIG: { admin: { enabled: false } },
      }) as never,
      createExecutionContext(),
    );
    expect(enabledByEnvOverride.status).toBe(200);

    // Configured frontend still serves /, /favicon.ico, and /_app/* even with admin disabled.
    const frontendWithDisabledAdmin = createEnv({
      FLAREBASE_ADMIN_ENABLED: 'false',
      ASSETS: { fetch: assetsFetch },
      FLAREBASE_CONFIG: { frontend: { directory: './web/dist', spaFallback: true } },
    }) as never;
    for (const path of ['/', '/favicon.ico', '/_app/chunk.js']) {
      const res = await worker.fetch(new Request(`http://localhost:8787${path}`), frontendWithDisabledAdmin, createExecutionContext());
      expect(res.status).toBe(200);
    }
  });
});
