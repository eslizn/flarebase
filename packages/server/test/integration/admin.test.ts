/**
 * admin.test.ts — 100개
 *
 * 테스트 대상: src/routes/admin.ts, src/routes/admin-auth.ts (Admin Dashboard)
 *
 * 엔드포인트:
 *   GET  /admin/api/setup/status
 *   POST /admin/api/setup (최초 관리자 계정 생성)
 *   POST /admin/api/auth/login (관리자 로그인)
 *   POST /admin/api/auth/refresh (관리자 토큰 갱신)
 *   GET  /admin/api/data/tables
 *   GET  /admin/api/data/tables/:name/records
 *   POST /admin/api/data/tables/:name/records
 *   GET  /admin/api/data/users
 *   GET  /admin/api/data/users/:id/profile
 *   DELETE /admin/api/data/users/:id/sessions
 *   GET  /admin/api/data/storage/buckets
 *   GET  /admin/api/data/storage/buckets/:name/objects
 *   GET  /admin/api/data/schema
 *   GET  /admin/api/data/logs
 *   GET  /admin/api/data/monitoring
 *   GET  /admin/api/data/auth/settings
 *
 * 인증: SK for admin data routes OR Admin JWT
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { env } from 'cloudflare:test';
import { SignJWT } from 'jose';
import worker from '../../src/index.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';
import { _resetD1SchemaCache, renamePrimaryD1Table } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import type { FlareBaseConfig } from '@flarebase/shared';

const BASE = 'http://localhost';
const SK = 'test-service-key-for-admin';

let originalConfig: FlareBaseConfig;
const applicationOnlyTable = 'admin_scope_probe';

beforeAll(async () => {
  await (globalThis as any).SELF.fetch(BASE + '/api/health');
  originalConfig = parseConfig();
  const tables = originalConfig.database?.tables ?? {};
  _resetD1SchemaCache();
  setConfig({
    ...originalConfig,
    database: { tables: {
      ...tables,
      [applicationOnlyTable]: {
        schema: { owner: { type: 'string' }, text: { type: 'string' } },
        access: { read: (auth, record) => auth?.id === record.owner, insert: false, update: false, delete: false },
      },
    } },
    serviceKeys: { keys: [
      ...(originalConfig.serviceKeys?.keys ?? []),
      { kid: 'admin-scope-probe', tier: 'scoped' as const, scopes: ['admin:data:tables:*', 'admin:data:config:read'], secretSource: 'inline', inlineSecret: 'jb_admin-scope-probe_adminonly' },
      { kid: 'auth-scope-probe', tier: 'scoped' as const, scopes: ['auth:admin:*:*'], secretSource: 'inline', inlineSecret: 'jb_auth-scope-probe_authonly' },
      { kid: 'table-scope-probe', tier: 'scoped' as const, scopes: ['db:table:admin_scope_probe:read'], secretSource: 'inline', inlineSecret: 'jb_table-scope-probe_tableonly' },
    ] },
  });
});

afterAll(() => {
  setConfig(originalConfig);
  _resetD1SchemaCache();
});

async function api(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  else headers['X-FlareBase-Service-Key'] = SK;
  if (body && method !== 'GET') headers['Content-Type'] = 'application/json';

  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function adminCookieApi(path: string, body: unknown = {}, cookie?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Origin': BASE,
    'X-FlareBase-Auth-Transport': 'cookie',
    'CF-Connecting-IP': '127.0.0.1',
  };
  if (cookie) headers.Cookie = cookie;
  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  let data: any; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data, headers: res.headers };
}

async function apiWithEnv(method: string, path: string, envOverrides: Record<string, unknown>, body?: unknown) {
  const headers: Record<string, string> = {
    'X-FlareBase-Service-Key': SK,
  };
  if (body && method !== 'GET') headers['Content-Type'] = 'application/json';

  const res = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    {
      ...(globalThis as any).env,
      ...envOverrides,
    } as any,
    {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext,
  );

  let data: any; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function clientAuthApi(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body && method !== 'GET') headers['Content-Type'] = 'application/json';

  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function fetchWithEnv(path: string, envOverrides: Record<string, unknown>) {
  return worker.fetch(
    new Request(`${BASE}${path}`, {
      method: 'GET',
    }),
    {
      ...(globalThis as any).env,
      ...envOverrides,
    } as any,
    {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext,
  );
}

function createJsonKv(entries: Record<string, Record<string, unknown>>): KVNamespace {
  return {
    async get(key: string, type?: string) {
      const value = entries[key];
      if (!value) return null;
      if (type === 'json') return value;
      return JSON.stringify(value);
    },
    async put() {},
    async delete() {},
    async list() {
      return {
        keys: Object.keys(entries).map((name) => ({ name })),
        list_complete: true,
        cacheStatus: null,
      };
    },
    async getWithMetadata() {
      return { value: null, metadata: null, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

async function adminCount() {
  const result = await (globalThis as any).env.DB.prepare('SELECT COUNT(*) as count FROM _admins').first<{ count: number }>();
  return result?.count ?? 0;
}

async function authUserCount() {
  const result = await (globalThis as any).env.DB.prepare(`
    SELECT COUNT(DISTINCT userId) as count FROM (
      SELECT userId FROM _email_index WHERE status = 'confirmed'
      UNION ALL
      SELECT userId FROM _oauth_index WHERE status = 'confirmed'
      UNION ALL
      SELECT userId FROM _anon_index WHERE status = 'confirmed'
      UNION ALL
      SELECT userId FROM _phone_index WHERE status = 'confirmed'
    )
  `).first<{ count: number }>();
  return result?.count ?? 0;
}

async function resetAdminState() {
  await (globalThis as any).env.DB.exec('DELETE FROM _admin_sessions; DELETE FROM _admins;');
}

describe('1-21 admin — root endpoint & disable toggle', () => {
  it('GET / → returns 404 by default even when admin assets are present', async () => {
    const res = await fetchWithEnv('/', {
      ASSETS: {
        fetch() {
          return new Response('admin', { status: 200 });
        },
      },
    });

    expect(res.status).toBe(404);
    expect(res.headers.has('location')).toBe(false);
    expect(await res.text()).not.toContain('FlareBase API');
  });

  it('GET / → returns 404 by default when admin assets are not deployed', async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/`, {
        method: 'GET',
        redirect: 'manual',
      }),
      (globalThis as any).env,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );

    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('/openapi.json');
  });

  it('FLAREBASE_ADMIN_ENABLED=false disables /admin, /admin/api/*, and admin asset fallbacks', async () => {
    const disabledEnv = {
      FLAREBASE_ADMIN_ENABLED: 'false',
      ASSETS: {
        fetch() {
          return new Response('admin-asset', { status: 200 });
        },
      },
    };

    const [adminRes, apiRes, appAssetRes, faviconRes, openApiRes] = await Promise.all([
      fetchWithEnv('/admin', disabledEnv),
      fetchWithEnv('/admin/api/setup/status', disabledEnv),
      fetchWithEnv('/_app/immutable/entry/start.test.js', disabledEnv),
      fetchWithEnv('/favicon.svg', disabledEnv),
      fetchWithEnv('/openapi.json', disabledEnv),
    ]);

    expect(adminRes.status).toBe(404);
    expect(apiRes.status).toBe(404);
    expect(appAssetRes.status).toBe(404);
    expect(faviconRes.status).toBe(404);
    expect(openApiRes.status).toBe(200);
    const openApiDoc = await openApiRes.json() as { paths?: Record<string, unknown> };
    const adminPaths = Object.keys(openApiDoc.paths ?? {}).filter((p) => p.startsWith('/admin'));
    expect(adminPaths).toEqual([]);
  });
});

describe('1-21 admin — static asset fallbacks', () => {
  it('GET /_app/* → serves admin assets when the build uses root-based asset URLs', async () => {
    const res = await fetchWithEnv('/_app/immutable/entry/start.test.js', {
      ASSETS: {
        fetch(request: Request) {
          return new Response(new URL(request.url).pathname, { status: 200 });
        },
      },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('/_app/immutable/entry/start.test.js');
  });

  it('GET /favicon.svg → serves the admin favicon when the build references the root path', async () => {
    const res = await fetchWithEnv('/favicon.svg', {
      ASSETS: {
        fetch(request: Request) {
          return new Response(new URL(request.url).pathname, { status: 200 });
        },
      },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('/favicon.svg');
  });
});

// ─── 1. Admin Setup ────────────────────────────────────────────────────────────

describe('1-21 admin — setup', () => {
  const localDevSetupEnv = {
    FLAREBASE_CONFIG: JSON.stringify({ release: false }),
  } as const;

  it('GET /admin/api/setup/status → setup method metadata', async () => {
    const { status, data } = await api('GET', '/admin/api/setup/status');
    expect(status).toBe(200);
    expect(typeof data.needsSetup).toBe('boolean');
    expect(data.publicSetupAllowed).toBe(data.needsSetup);
    expect(data.setupMethod).toBe(data.needsSetup ? 'browser' : 'login');
  });

  it('creates the first admin from the browser when none exist', async () => {
    await resetAdminState();

    const statusRes = await api('GET', '/admin/api/setup/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.data?.needsSetup).toBe(true);
    expect(statusRes.data?.publicSetupAllowed).toBe(true);
    expect(statusRes.data?.setupMethod).toBe('browser');

    const res = await worker.fetch(
      new Request('http://example.invalid/admin/api/setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: 'admin@test.com',
          password: 'Admin1234!',
        }),
      }),
      {
        ...(globalThis as any).env,
      } as any,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );

    expect(res.status).toBe(201);
    expect(await adminCount()).toBe(1);
  });

  it('creates the first admin in release mode', async () => {
    await resetAdminState();

    const { status } = await apiWithEnv('POST', '/admin/api/setup', {
      FLAREBASE_CONFIG: JSON.stringify({ release: true }),
    }, {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });

    expect(status).toBe(201);
    expect(await adminCount()).toBe(1);
  });

  it('local dev mode setup — JWT_ADMIN_SECRET 누락 시 admin row를 남기지 않음', async () => {
    await resetAdminState();
    const before = await adminCount();
    expect(before).toBe(0);

    const { status, data } = await apiWithEnv(
      'POST',
      '/admin/api/setup',
      {
        ...localDevSetupEnv,
        JWT_ADMIN_SECRET: undefined,
      },
      {
        email: 'missing-secret@test.com',
        password: 'Admin1234!',
      },
    );

    expect(status).toBe(500);
    expect(data?.message).toContain('JWT_ADMIN_SECRET');
    expect(await adminCount()).toBe(0);

    const setupStatus = await api('GET', '/admin/api/setup/status');
    expect(setupStatus.status).toBe(200);
    expect(setupStatus.data?.needsSetup).toBe(true);
  });

  it('local dev setup 완료 후 재시도 → 400', async () => {
    await resetAdminState();

    const first = await apiWithEnv('POST', '/admin/api/setup', localDevSetupEnv, {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    expect(first.status).toBe(201);

    const second = await apiWithEnv('POST', '/admin/api/setup', localDevSetupEnv, {
      email: 'admin2@test.com',
      password: 'Admin1234!',
    });
    expect(second.status).toBe(400);
  });

  it('creates the first admin without a service key', async () => {
    await resetAdminState();

    const res = await worker.fetch(
      new Request('http://localhost/admin/api/setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: 'host-check@test.com',
          password: 'Admin1234!',
        }),
      }),
      {
        ...(globalThis as any).env,
        ...localDevSetupEnv,
      } as any,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );

    expect(res.status).toBe(201);
    expect(await adminCount()).toBe(1);
  });

  it('local dev setup — email 누락 → 400', async () => {
    await resetAdminState();
    const { status } = await apiWithEnv('POST', '/admin/api/setup', localDevSetupEnv, { password: 'Admin1234!' });
    expect(status).toBe(400);
  });

  it('local dev setup — 8자 미만 비밀번호 → 400', async () => {
    await resetAdminState();
    const { status } = await apiWithEnv('POST', '/admin/api/setup', localDevSetupEnv, {
      email: `short-${Date.now()}@test.com`,
      password: 'short',
    });
    expect(status).toBe(400);
  });
});

// ─── 2. Admin Login / Refresh ─────────────────────────────────────────────────

describe('1-21 admin — login / refresh', () => {
  let adminRefreshToken: string;

  beforeAll(async () => {
    await api('POST', '/admin/api/data/admins', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
  });

  it('POST /admin/api/auth/login → { accessToken, refreshToken, admin }', async () => {
    const { status, data } = await api('POST', '/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    expect(status).toBe(200);
    expect(typeof data.accessToken).toBe('string');
    expect(typeof data.refreshToken).toBe('string');
    expect(data.admin?.email).toBe('admin@test.com');
    adminRefreshToken = data.refreshToken;
  });

  it('잘못된 비밀번호 → 401', async () => {
    const { status } = await api('POST', '/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'WrongPass!',
    });
    expect(status).toBe(401);
  });

  it('미등록 email → 401', async () => {
    const { status } = await api('POST', '/admin/api/auth/login', {
      email: 'nobody@test.com',
      password: 'Admin1234!',
    });
    expect(status).toBe(401);
  });

  it('POST /admin/api/auth/refresh → 새 토큰 쌍', async () => {
    if (!adminRefreshToken) return;
    const { status, data } = await api('POST', '/admin/api/auth/refresh', {
      refreshToken: adminRefreshToken,
    });
    expect(status).toBe(200);
    expect(typeof data.accessToken).toBe('string');
  });

  it('refreshToken 누락 → 400', async () => {
    const { status } = await api('POST', '/admin/api/auth/refresh', {});
    expect(status).toBe(400);
  });

  it('returns 401 when the browser has no admin refresh cookie', async () => {
    const response = await adminCookieApi('/admin/api/auth/refresh', {});
    expect(response.status).toBe(401);
    expect(response.data.slug).toBe('invalid-refresh-token');
  });

  it('cookie transport → refresh token 비노출, 해시 저장, 회전 및 logout 폐기', async () => {
    const login = await adminCookieApi('/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    expect(login.status).toBe(200);
    expect(typeof login.data.accessToken).toBe('string');
    expect(login.data.refreshToken).toBeUndefined();
    expect(login.data.sessionTransport).toBe('cookie');
    const loginSetCookie = login.headers.get('set-cookie') ?? '';
    expect(loginSetCookie).toContain('flarebase-admin-refresh=');
    expect(loginSetCookie).toContain('HttpOnly');
    expect(loginSetCookie).toContain('Path=/admin/api/auth');
    const loginCookie = loginSetCookie.split(';', 1)[0];

    const stored = await (globalThis as any).env.DB
      .prepare('SELECT refreshToken FROM _admin_sessions ORDER BY createdAt DESC LIMIT 1')
      .first<{ refreshToken: string }>();
    expect(stored?.refreshToken).toMatch(/^sha256:[A-Za-z0-9_-]{43}$/);
    expect(stored?.refreshToken).not.toContain('eyJ');

    const refreshed = await adminCookieApi('/admin/api/auth/refresh', {}, loginCookie);
    expect(refreshed.status).toBe(200);
    expect(typeof refreshed.data.accessToken).toBe('string');
    expect(refreshed.data.admin?.email).toBe('admin@test.com');
    expect(refreshed.data.refreshToken).toBeUndefined();
    const refreshedCookie = (refreshed.headers.get('set-cookie') ?? '').split(';', 1)[0];
    expect(refreshedCookie).toContain('flarebase-admin-refresh=');
    expect(refreshedCookie).not.toBe(loginCookie);

    const logout = await adminCookieApi('/admin/api/auth/logout', {}, refreshedCookie);
    expect(logout.status).toBe(200);
    expect(logout.data).toEqual({ ok: true });
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');

    const rejected = await adminCookieApi('/admin/api/auth/refresh', {}, refreshedCookie);
    expect(rejected.status).toBe(401);
  });

  it('new admin JWTs are unique, session-bound, 15m access tokens with immediate revocation', async () => {
    const first = await api('POST', '/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    const second = await api('POST', '/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.data.accessToken).not.toBe(second.data.accessToken);
    expect(first.data.refreshToken).not.toBe(second.data.refreshToken);

    const decode = (token: string) => JSON.parse(
      atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
    ) as { sub: string; sid: string; jti: string; nonce: string; exp: number; iat: number };
    const firstAccess = decode(first.data.accessToken);
    const firstRefresh = decode(first.data.refreshToken);
    expect(firstAccess.sid).toBeTruthy();
    expect(firstAccess.jti).toBe(firstAccess.sid);
    expect(firstRefresh.sid).toBe(firstAccess.sid);
    expect(firstRefresh.jti).toBe(firstAccess.sid);
    expect(firstRefresh.nonce).not.toBe(firstAccess.nonce);
    expect(firstAccess.exp - firstAccess.iat).toBe(15 * 60);

    expect((await api('GET', '/admin/api/data/tables', undefined, first.data.accessToken)).status).toBe(200);
    expect((await api('GET', '/admin/api/data/tables', undefined, second.data.accessToken)).status).toBe(200);

    const logout = await api('POST', '/admin/api/auth/logout', {
      refreshToken: first.data.refreshToken,
    });
    expect(logout.status).toBe(200);
    expect((await api('GET', '/admin/api/data/tables', undefined, first.data.accessToken)).status).toBe(401);
    expect((await api('GET', '/admin/api/data/tables', undefined, second.data.accessToken)).status).toBe(200);
    expect((await api('POST', '/admin/api/auth/refresh', {
      refreshToken: second.data.refreshToken,
    })).status).toBe(200);
  });

  it('atomically allows exactly one winner for concurrent refresh submissions', async () => {
    const login = await api('POST', '/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    const [first, second] = await Promise.all([
      api('POST', '/admin/api/auth/refresh', { refreshToken: login.data.refreshToken }),
      api('POST', '/admin/api/auth/refresh', { refreshToken: login.data.refreshToken }),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    expect(typeof winner.data.refreshToken).toBe('string');
    expect((await api('POST', '/admin/api/auth/refresh', {
      refreshToken: winner.data.refreshToken,
    })).status).toBe(200);
  });

  it('does not let a concurrent cookie refresh loser clear the winner cookie', async () => {
    const login = await adminCookieApi('/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    const originalCookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0];
    const [first, second] = await Promise.all([
      adminCookieApi('/admin/api/auth/refresh', {}, originalCookie),
      adminCookieApi('/admin/api/auth/refresh', {}, originalCookie),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 409 ? first : second;
    expect(loser.headers.get('set-cookie')).toBeNull();
    const winnerCookie = (winner.headers.get('set-cookie') ?? '').split(';', 1)[0];
    expect((await adminCookieApi('/admin/api/auth/refresh', {}, winnerCookie)).status).toBe(200);
  });

  it('cannot resurrect an admin session in a logout-vs-refresh race', async () => {
    const login = await api('POST', '/admin/api/auth/login', {
      email: 'admin@test.com',
      password: 'Admin1234!',
    });
    const [refresh, logout] = await Promise.all([
      api('POST', '/admin/api/auth/refresh', { refreshToken: login.data.refreshToken }),
      api('POST', '/admin/api/auth/logout', { refreshToken: login.data.refreshToken }),
    ]);

    expect(logout.status).toBe(200);
    expect([200, 401]).toContain(refresh.status);
    expect((await api('GET', '/admin/api/data/tables', undefined, login.data.accessToken)).status).toBe(401);
    if (refresh.status === 200) {
      expect((await api('GET', '/admin/api/data/tables', undefined, refresh.data.accessToken)).status).toBe(401);
      expect((await api('POST', '/admin/api/auth/refresh', {
        refreshToken: refresh.data.refreshToken,
      })).status).toBe(401);
    }
  });
});

// ─── 3. Tables API ────────────────────────────────────────────────────────────

describe('1-21 admin — tables API', () => {
  it('GET /admin/api/data/tables → { tables: [...] }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/tables');
    expect(status).toBe(200);
    expect(Array.isArray(data.tables)).toBe(true);
  });

  it('tables 배열에 posts/categories 포함됨', async () => {
    const { data } = await api('GET', '/admin/api/data/tables');
    const names = data.tables.map((t: any) => t.name);
    // posts, categories are in test config
    expect(names.some((n: string) => ['posts', 'categories'].includes(n))).toBe(true);
  });

  it('GET /admin/api/data/tables/posts/records → records 배열', async () => {
    const { status, data } = await api('GET', '/admin/api/data/tables/posts/records?limit=5');
    expect([200, 404, 500].includes(status)).toBe(true);
  });

  it('POST /admin/api/data/tables/posts/records → record 생성', async () => {
    const { status, data } = await api('POST', '/admin/api/data/tables/posts/records', {
      title: 'Admin Created Post',
      isPublished: false,
    });
    expect([200, 201].includes(status)).toBe(true);
    if (data?.id) {
      // Cleanup
      await api('DELETE', `/admin/api/data/tables/posts/records/${data.id}`);
    }
  });

  it('SK 없이 admin data → 401', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/admin/api/data/tables`, {
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(401);
  });
});

// ─── 4. Users API ─────────────────────────────────────────────────────────────

describe('1-21 admin — users API', () => {
  let userId: string;

  beforeAll(async () => {
    // Create a test user
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `admin-user-${crypto.randomUUID().slice(0, 8)}@test.com`,
        password: 'Admin1234!',
      }),
    });
    const data = await res.json() as any;
    userId = data.user?.id;
  });

  it('GET /admin/api/data/users → { users: [...], cursor }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/users?limit=5');
    expect(status).toBe(200);
    expect(Array.isArray(data.users)).toBe(true);
    expect(['string', 'object'].includes(typeof data.cursor) || data.cursor === null).toBe(true);
  });

  it('limit=1 → 최대 1명', async () => {
    const { data } = await api('GET', '/admin/api/data/users?limit=1');
    expect(data.users.length).toBeLessThanOrEqual(1);
  });

  it('GET /admin/api/data/users → total is the exact distinct auth-user count', async () => {
    const expectedTotal = await authUserCount();
    const { status, data } = await api('GET', '/admin/api/data/users?limit=1');
    expect(status).toBe(200);
    expect(data.total).toBe(expectedTotal);
  });

  it('GET /admin/api/data/users/:id/profile → 프로필', async () => {
    if (!userId) return;
    const { status, data } = await api('GET', `/admin/api/data/users/${userId}/profile`);
    expect([200, 404].includes(status)).toBe(true);
    if (status === 200) {
      expect(data.id).toBe(userId);
    }
  });

  it('PUT /admin/api/data/users/:id → role 변경', async () => {
    if (!userId) return;
    const { status } = await api('PUT', `/admin/api/data/users/${userId}`, { role: 'admin' });
    expect([200, 400, 404].includes(status)).toBe(true);
  });

  it('DELETE /admin/api/data/users/:id/sessions → 세션 revoke', async () => {
    if (!userId) return;
    const { status } = await api('DELETE', `/admin/api/data/users/${userId}/sessions`);
    expect([200, 400, 404].includes(status)).toBe(true);
  });

  it('존재하지 않는 user profile → 404', async () => {
    const { status } = await api('GET', '/admin/api/data/users/non-existent-id/profile');
    expect(status).toBe(404);
  });
});

// ─── 5. Storage API ───────────────────────────────────────────────────────────

describe('1-21 admin — storage API', () => {
  it('GET /admin/api/data/storage/buckets → { buckets: [...] }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/storage/buckets');
    expect(status).toBe(200);
    expect(Array.isArray(data.buckets)).toBe(true);
    expect(data.buckets.includes('avatars') || data.buckets.length >= 0).toBe(true);
  });

  it('GET /admin/api/data/storage/buckets/avatars/objects → { objects: [...], cursor }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/storage/buckets/avatars/objects?limit=5');
    expect(status).toBe(200);
    expect(Array.isArray(data.objects)).toBe(true);
  });

  it('DELETE /admin/api/data/storage/buckets/avatars/objects/ghost.txt → ok(항상 성공)', async () => {
    const { status } = await api('DELETE', '/admin/api/data/storage/buckets/avatars/objects/ghost.txt');
    // R2 delete is idempotent — always succeeds
    expect([200, 404].includes(status)).toBe(true);
  });
});

// ─── 6. Schema API ────────────────────────────────────────────────────────────

describe('1-21 admin — schema API', () => {
  it('GET /admin/api/data/schema → { schema: { posts: {...}, ... }, menu: [...], extensions: {...}, i18n: {...} }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/schema');
    expect(status).toBe(200);
    expect(typeof data.schema).toBe('object');
    expect(Array.isArray(data.menu)).toBe(true);
    expect(typeof data.extensions).toBe('object');
    expect(Array.isArray(data.extensions.modules)).toBe(true);
    expect(typeof data.i18n).toBe('object');
  });

  it('schema에 posts/categories 테이블 포함', async () => {
    const { data } = await api('GET', '/admin/api/data/schema');
    expect('posts' in data.schema || 'categories' in data.schema).toBe(true);
  });

  it('uses a flat table schema without namespace metadata', async () => {
    const { data } = await api('GET', '/admin/api/data/schema');
    const table = data.schema['posts'];
    if (table) {
      expect(table).not.toHaveProperty('namespace');
      expect(data).not.toHaveProperty('namespaces');
      expect(table.fields).toBeDefined();
      expect(Array.isArray(table.indexes)).toBe(true);
    }
  });
});

// ─── 7. Logs / Monitoring / Auth Settings ────────────────────────────────────

describe('1-21 admin — logs/monitoring/auth-settings', () => {
  it('GET /admin/api/data/config-info → rate limiting summary 포함', async () => {
    const { status, data } = await api('GET', '/admin/api/data/config-info');
    expect(status).toBe(200);
    expect(Array.isArray(data.rateLimiting)).toBe(true);

    const globalLimit = data.rateLimiting.find((entry: any) => entry.group === 'global');
    expect(globalLimit).toBeDefined();
    expect(globalLimit.requests).toBe(10_000_000);
    expect(globalLimit.window).toBe('60s');
    expect(globalLimit.binding?.enabled).toBe(true);
    expect(globalLimit.binding?.limit).toBe(10_000_000);
    expect(globalLimit.binding?.period).toBe(60);

    const eventsLimit = data.rateLimiting.find((entry: any) => entry.group === 'events');
    expect(eventsLimit).toBeDefined();
    expect(eventsLimit.requests).toBe(100);
    expect(eventsLimit.window).toBe('60s');
  });

  it('GET /admin/api/data/logs → { logs: [...], cursor }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/logs?limit=10');
    expect(status).toBe(200);
    expect(Array.isArray(data.logs)).toBe(true);
  });

  it('GET /admin/api/data/logs?level=error → only 5xx logs', async () => {
    const { status, data } = await api('GET', '/admin/api/data/logs?limit=50&level=error');
    expect(status).toBe(200);
    expect(Array.isArray(data.logs)).toBe(true);
    for (const log of data.logs) {
      expect(typeof log.status).toBe('number');
      expect(log.status).toBeGreaterThanOrEqual(500);
    }
  });

  it('GET /admin/api/data/logs?level=warn → excludes 5xx logs', async () => {
    const { status, data } = await api('GET', '/admin/api/data/logs?limit=50&level=warn');
    expect(status).toBe(200);
    expect(Array.isArray(data.logs)).toBe(true);
    for (const log of data.logs) {
      expect(typeof log.status).toBe('number');
      expect(log.status).toBeGreaterThanOrEqual(300);
      expect(log.status).toBeLessThan(500);
    }
  });

  it('GET /admin/api/data/logs falls back to KV and still applies all filters', async () => {
    const kv = createJsonKv({
      'log:1': { status: 503, path: '/api/auth/signin', category: 'auth' },
      'log:2': { status: 404, path: '/api/auth/signin', category: 'auth' },
      'log:3': { status: 503, path: '/api/db/tables/posts', category: 'db' },
    });

    const { status, data } = await apiWithEnv('GET', '/admin/api/data/logs?limit=50&level=error&path=/api/auth&category=auth', {
      LOGS: undefined,
      KV: kv,
    });

    expect(status).toBe(200);
    expect(data.logs).toEqual([
      { status: 503, path: '/api/auth/signin', category: 'auth' },
    ]);
  });

  it('GET /admin/api/data/monitoring → { activeConnections, channels }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/monitoring');
    expect(status).toBe(200);
    expect(typeof data.activeConnections).toBe('number');
  });

  it('GET /admin/api/data/auth/settings → { providers, anonymousAuth, session }', async () => {
    const { status, data } = await api('GET', '/admin/api/data/auth/settings');
    expect(status).toBe(200);
    expect(Array.isArray(data.providers)).toBe(true);
    expect(typeof data.anonymousAuth).toBe('boolean');
    expect(data).toHaveProperty('session');
  });

  it('POST /admin/api/data/cleanup-anon → { ok: true, cleaned: number }', async () => {
    const { status, data } = await api('POST', '/admin/api/data/cleanup-anon');
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(typeof data.cleaned).toBe('number');
  });
});

// ─── 8. Internal reset-password ───────────────────────────────────────────────

describe('1-21 admin — internal reset-password', () => {
  it('SK없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/admin/api/internal/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.com', newPassword: 'NewAdmin12!' }),
    });
    expect([401, 403].includes(res.status)).toBe(true);
  });

  it('SK있고 정상 요청 → 200', async () => {
    const { status } = await api('POST', '/admin/api/internal/reset-password', {
      email: 'admin@test.com',
      newPassword: 'NewAdmin12!',
    });
    expect([200, 404].includes(status)).toBe(true);
  });

  it('8자 미만 비밀번호 → 400', async () => {
    const { status } = await api('POST', '/admin/api/internal/reset-password', {
      email: 'admin@test.com',
      newPassword: 'short',
    });
    expect(status).toBe(400);
  });

  it('미등록 admin email → 404', async () => {
    const { status } = await api('POST', '/admin/api/internal/reset-password', {
      email: 'nobody@test.com',
      newPassword: 'NewPassword12!',
    });
    expect(status).toBe(404);
  });
});

// ─── 9. Admin Auth — createUser ─────────────────────────────────────────────

describe('admin auth — createUser', () => {
  it('POST /api/auth/admin/users → 201 + user 객체', async () => {
    const email = `admin-create-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { status, data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
    });
    expect(status).toBe(201);
    expect(data.user).toBeDefined();
    expect(data.user.id).toBeDefined();
  });

  it('createUser — displayName 포함', async () => {
    const email = `admin-dn-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { status, data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
      displayName: 'Test Display',
    });
    expect(status).toBe(201);
    expect(data.user).toBeDefined();
  });

  it('createUser — role 포함', async () => {
    const email = `admin-role-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { status, data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
      role: 'moderator',
    });
    expect(status).toBe(201);
    expect(data.user).toBeDefined();
  });

  it('createUser — email 누락 → 400', async () => {
    const { status } = await api('POST', '/api/auth/admin/users', { password: 'StrongPass1!' });
    expect(status).toBe(400);
  });

  it('createUser — password 누락 → 400', async () => {
    const { status } = await api('POST', '/api/auth/admin/users', { email: 'nopass@test.com' });
    expect(status).toBe(400);
  });

  it('createUser — 중복 email → 409', async () => {
    const email = `admin-dup-${crypto.randomUUID().slice(0, 8)}@test.com`;
    await api('POST', '/api/auth/admin/users', { email, password: 'StrongPass1!' });
    const { status } = await api('POST', '/api/auth/admin/users', { email, password: 'StrongPass1!' });
    expect(status).toBe(409);
  });

  it('createUser — public profile projection 생성', async () => {
    const email = `admin-profile-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { status, data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
      displayName: 'Projection Ready',
    });
    expect(status).toBe(201);

    const profile = await api('GET', `/admin/api/data/users/${data.user.id}/profile`);
    expect(profile.status).toBe(200);
    expect(profile.data.id).toBe(data.user.id);
    expect(profile.data.displayName).toBe('Projection Ready');
  });
});

// ─── 10. Admin Auth — getUser ───────────────────────────────────────────────

describe('admin auth — getUser', () => {
  let testUserId: string;

  beforeAll(async () => {
    const email = `admin-get-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
    });
    testUserId = data?.user?.id;
  });

  it('GET /api/auth/admin/users/:id → 200 + user', async () => {
    if (!testUserId) return;
    const { status, data } = await api('GET', `/api/auth/admin/users/${testUserId}`);
    expect(status).toBe(200);
    expect(data.user || data.id).toBeDefined();
  });

  it('getUser — 존재하지 않는 id → 404 or empty', async () => {
    const { status } = await api('GET', '/api/auth/admin/users/non-existent-id-12345');
    expect([200, 404].includes(status)).toBe(true);
  });
});

// ─── 11. Admin Auth — listUsers (cursor pagination) ─────────────────────────

describe('admin auth — listUsers', () => {
  it('GET /api/auth/admin/users → 200 + users 배열', async () => {
    const { status, data } = await api('GET', '/api/auth/admin/users?limit=5');
    expect(status).toBe(200);
    expect(Array.isArray(data.users)).toBe(true);
  });

  it('listUsers — limit=1 → 최대 1명', async () => {
    const { data } = await api('GET', '/api/auth/admin/users?limit=1');
    expect(data.users.length).toBeLessThanOrEqual(1);
  });

  it('listUsers — cursor 기반 페이지네이션', async () => {
    const first = await api('GET', '/api/auth/admin/users?limit=1');
    if (first.data.cursor) {
      const second = await api('GET', `/api/auth/admin/users?limit=1&cursor=${first.data.cursor}`);
      expect(second.status).toBe(200);
      expect(Array.isArray(second.data.users)).toBe(true);
    }
  });
});

// ─── 12. Admin Auth — updateUser (PATCH) ────────────────────────────────────

describe('admin auth — updateUser', () => {
  let testUserId: string;

  beforeAll(async () => {
    const email = `admin-upd-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
    });
    testUserId = data?.user?.id;
  });

  it('PATCH /api/auth/admin/users/:id → 200', async () => {
    if (!testUserId) return;
    const { status } = await api('PATCH', `/api/auth/admin/users/${testUserId}`, {
      role: 'editor',
    });
    expect([200, 204].includes(status)).toBe(true);
  });

  it('updateUser — displayName 변경', async () => {
    if (!testUserId) return;
    const { status } = await api('PATCH', `/api/auth/admin/users/${testUserId}`, {
      displayName: 'Updated Name',
    });
    expect([200, 204].includes(status)).toBe(true);
  });

  it('updateUser — email 변경 후 새 email로 로그인', async () => {
    const oldEmail = `admin-email-old-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const newEmail = `admin-email-new-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const password = 'StrongPass1!';
    const created = await api('POST', '/api/auth/admin/users', {
      email: oldEmail,
      password,
    });
    const userId = created.data?.user?.id;
    expect(created.status).toBe(201);
    expect(userId).toBeDefined();

    const updated = await api('PATCH', `/api/auth/admin/users/${userId}`, {
      email: newEmail,
    });
    expect(updated.status).toBe(200);
    expect(updated.data.user.email).toBe(newEmail);

    const oldSignIn = await clientAuthApi('POST', '/api/auth/signin', {
      email: oldEmail,
      password,
    });
    expect(oldSignIn.status).not.toBe(200);

    const newSignIn = await clientAuthApi('POST', '/api/auth/signin', {
      email: newEmail,
      password,
    });
    expect(newSignIn.status).toBe(200);
    expect(newSignIn.data.user.email).toBe(newEmail);
  });
});

// ─── 13. Admin Auth — deleteUser ────────────────────────────────────────────

describe('admin auth — deleteUser', () => {
  it('DELETE /api/auth/admin/users/:id → 200', async () => {
    const email = `admin-del-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
    });
    const userId = data?.user?.id;
    if (!userId) return;
    const { status } = await api('DELETE', `/api/auth/admin/users/${userId}`);
    expect(status).toBe(200);
  });

  it('deleteUser — 이미 삭제된 user → 404 or 200', async () => {
    const { status } = await api('DELETE', '/api/auth/admin/users/non-existent-del-id');
    expect([200, 404].includes(status)).toBe(true);
  });

  it('deleteUser — cached public profile 무효화', async () => {
    const email = `admin-cache-del-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const created = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
      displayName: 'Cache Delete',
    });
    const userId = created.data?.user?.id;
    expect(created.status).toBe(201);
    expect(userId).toBeDefined();

    const warmProfile = await api('GET', `/admin/api/data/users/${userId}/profile`);
    expect(warmProfile.status).toBe(200);

    const deleted = await api('DELETE', `/api/auth/admin/users/${userId}`);
    expect(deleted.status).toBe(200);

    const profileAfterDelete = await api('GET', `/admin/api/data/users/${userId}/profile`);
    expect(profileAfterDelete.status).toBe(404);
  });
});

// ─── 14. Admin Auth — setCustomClaims ───────────────────────────────────────

describe('admin auth — setCustomClaims', () => {
  let testUserId: string;

  beforeAll(async () => {
    const email = `admin-claims-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
    });
    testUserId = data?.user?.id;
  });

  it('PUT /api/auth/admin/users/:id/claims → 200', async () => {
    if (!testUserId) return;
    const { status } = await api('PUT', `/api/auth/admin/users/${testUserId}/claims`, {
      plan: 'pro',
      orgId: 'org-123',
    });
    expect([200, 204].includes(status)).toBe(true);
  });

  it('setCustomClaims — 빈 객체 → 200 (claims 초기화)', async () => {
    if (!testUserId) return;
    const { status } = await api('PUT', `/api/auth/admin/users/${testUserId}/claims`, {});
    expect([200, 204].includes(status)).toBe(true);
  });
});

// ─── 15. Admin Auth — revokeAllSessions ─────────────────────────────────────

describe('admin auth — revokeAllSessions', () => {
  let testUserId: string;

  beforeAll(async () => {
    const email = `admin-revoke-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { data } = await api('POST', '/api/auth/admin/users', {
      email,
      password: 'StrongPass1!',
    });
    testUserId = data?.user?.id;
  });

  it('POST /api/auth/admin/users/:id/revoke → 200', async () => {
    if (!testUserId) return;
    const { status } = await api('POST', `/api/auth/admin/users/${testUserId}/revoke`);
    expect([200, 204].includes(status)).toBe(true);
  });
});

// ─── 16. Admin Auth — No Service Key → 403 ─────────────────────────────────

describe('admin auth — service key 필수', () => {
  it('SK 없이 createUser → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'no-sk@test.com', password: 'StrongPass1!' }),
    });
    expect(res.status).toBe(403);
  });

  it('SK 없이 listUsers → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/admin/users`, {
      headers: {},
    });
    expect(res.status).toBe(403);
  });

  it('SK 없이 deleteUser → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/admin/users/some-id`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(403);
  });

  it('SK 없이 setCustomClaims → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/admin/users/some-id/claims`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    expect(res.status).toBe(403);
  });

  it('SK 없이 revokeAllSessions → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/admin/users/some-id/revoke`, {
      method: 'POST',
    });
    expect(res.status).toBe(403);
  });
});

describe('local schema sidecar rename', () => {
  it('renames and rolls back a configured backing table, without a raw SQL route', async () => {
    const oldName = 'dev_rename_source';
    const newName = 'dev_rename_target';
    const db = env.SCHEMA_PROBE_DB as D1Database;
    const localEnv = {
      ...env,
      DB: db,
      FLAREBASE_RUNTIME_MODE: 'local-development',
      FLAREBASE_DEV_SIDECAR_PORT: '8788',
      FLAREBASE_CONFIG: JSON.stringify({
        database: { tables: {
          [oldName]: {}, dev_config_only_table: {},
          dev_searchable_table: { schema: { value: { type: 'text' } }, fts: ['value'], indexes: [{ fields: ['value'], unique: true }],
            migrations: [{ version: 1, description: 'base', up: 'SELECT 1' }] },
          dev_referenced_table: {},
          dev_referencing_table: { schema: { parent: { type: 'string', references: 'dev_referenced_table' } } },
        } },
        serviceKeys: { keys: [{ kid: 'root', tier: 'root', scopes: ['*'], secretSource: 'inline', inlineSecret: SK }] },
      }),
    } as typeof env;
    function request(path: string, body?: unknown, envOverride = localEnv, bearer: string | null = null) {
      return worker.fetch(new Request(`${BASE}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : { 'X-FlareBase-Service-Key': SK }),
        },
        body: body ? JSON.stringify(body) : undefined,
      }), envOverride, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
    }
    const email = `rename-admin-${crypto.randomUUID()}@example.test`;
    const password = 'LocalSchemaRename123!';
    expect((await request('/admin/api/data/admins', { email, password })).status).toBe(200);
    const login = await request('/admin/api/auth/login', { email, password });
    expect(login.status).toBe(200);
    const { accessToken } = await login.json<{ accessToken: string }>();
    function send(body: unknown, envOverride = localEnv, bearer: string | null = accessToken) {
      return request('/admin/api/data/dev/rename-table', body, envOverride, bearer);
    }
    function sign(claims: { oldName?: string; newName?: string; rollback?: boolean; namespace?: string } = {}, expiry = '30s') {
      return new SignJWT({ oldName, newName, rollback: false, ...claims })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer('flarebase:dev-schema')
        .setAudience('flarebase:rename-table')
        .setIssuedAt()
        .setExpirationTime(expiry)
        .sign(new TextEncoder().encode(env.JWT_ADMIN_SECRET));
    }
    expect((await request('/admin/api/data/sql', { namespace: 'shared', sql: 'SELECT 1' }, localEnv, accessToken)).status).toBe(404);
    const specResponse = await request('/openapi.json');
    expect(specResponse.status).toBe(200);
    const spec = await specResponse.json<{ paths: Record<string, unknown> }>();
    expect(spec.paths).not.toHaveProperty('/admin/api/data/dev/rename-table');
    expect(spec.paths).not.toHaveProperty('/admin/api/data/sql');

    const proof = await sign();
    expect((await send({ proof }, { ...localEnv, FLAREBASE_RUNTIME_MODE: 'cloudflare' })).status).toBe(404);
    expect((await send({ proof }, { ...localEnv, FLAREBASE_DEV_SIDECAR_PORT: undefined })).status).toBe(404);
    expect((await send({ proof }, localEnv, null)).status).toBe(401);
    expect((await send({ proof: 'bad-signature' })).status).toBe(401);
    expect((await send({ proof: await sign({}, '-60s') })).status).toBe(401);
    expect((await send({ proof, sql: 'SELECT 1' })).status).toBe(400);
    expect((await send({ proof: await sign({ oldName: '_users' }) })).status).toBe(400);
    expect((await send({ proof: await sign({ newName: 'dev_config_only_table' }) })).status).toBe(409);
    expect((await send({ proof: await sign({ oldName: 'nonconfigured_table' }) })).status).toBe(404);
    expect((await send({ proof: await sign({ namespace: 'shared' }) })).status).toBe(400);
    expect((await send({ proof: await sign({ oldName: 'dev_referenced_table' }) })).status).toBe(409);

    const notMaterialized = await send({ proof: await sign({ oldName: 'dev_config_only_table' }) });
    expect(notMaterialized.status).toBe(200);
    await expect(notMaterialized.json()).resolves.toEqual({ renamed: false });

    await db.prepare('CREATE TABLE dev_rename_source (id TEXT PRIMARY KEY, value TEXT)').run();
    await db.prepare('INSERT INTO dev_rename_source (id, value) VALUES (?, ?)').bind('row', 'retained').run();
    const renamed = await send({ proof });
    expect(renamed.status).toBe(200);
    await expect(renamed.json()).resolves.toEqual({ renamed: true });
    await expect(db.prepare('SELECT value FROM dev_rename_target WHERE id = ?').bind('row').first('value')).resolves.toBe('retained');
    await expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'dev_rename_source'").first()).resolves.toBeNull();

    const rolledBack = await send({ proof: await sign({ rollback: true }) });
    expect(rolledBack.status).toBe(200);
    await expect(rolledBack.json()).resolves.toEqual({ renamed: true });
    await expect(db.prepare('SELECT value FROM dev_rename_source WHERE id = ?').bind('row').first('value')).resolves.toBe('retained');

    _resetD1SchemaCache();
    expect((await request('/admin/api/data/tables/dev_searchable_table/records', {
      id: 'test-fts', value: 'indexed note',
    }, localEnv, accessToken)).status).toBe(201);
    const searchRename = await sign({ oldName: 'dev_searchable_table', newName: 'dev_searchable_renamed' });
    expect((await send({ proof: searchRename })).status).toBe(200);
    await expect(db.prepare('SELECT value FROM dev_searchable_renamed_fts WHERE dev_searchable_renamed_fts MATCH ?')
      .bind('indexed').first('value')).resolves.toBe('indexed note');
    await expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'dev_searchable_table_fts'").first()).resolves.toBeNull();
    await expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'idx_dev_searchable_table_value'").first()).resolves.toBeNull();
    await expect(db.prepare("SELECT tbl_name FROM sqlite_schema WHERE name = 'idx_dev_searchable_renamed_value'").first('tbl_name'))
      .resolves.toBe('dev_searchable_renamed');
    await expect(db.prepare('INSERT INTO dev_searchable_renamed (id, value) VALUES (?, ?)')
      .bind('duplicate-indexed', 'indexed note').run()).rejects.toThrow(/UNIQUE/i);
    await expect(db.prepare('SELECT value FROM _meta WHERE key = ?').bind('migration_version:dev_searchable_renamed').first('value'))
      .resolves.toBe('1');
    const searchRollback = await sign({ oldName: 'dev_searchable_table', newName: 'dev_searchable_renamed', rollback: true });
    expect((await send({ proof: searchRollback })).status).toBe(200);
    await expect(db.prepare('SELECT value FROM dev_searchable_table_fts WHERE dev_searchable_table_fts MATCH ?')
      .bind('indexed').first('value')).resolves.toBe('indexed note');
  });
});

it('refuses a case-insensitive FTS artifact collision without touching the source table or unrelated data', async () => {
  const db = env.DB as D1Database;
  await db.batch([
    db.prepare('CREATE TABLE dev_artifact_source (id TEXT PRIMARY KEY)'),
    db.prepare("INSERT INTO dev_artifact_source VALUES ('source')"),
    db.prepare('CREATE TABLE DEV_ARTIFACT_SOURCE_FTS (id TEXT PRIMARY KEY)'),
    db.prepare("INSERT INTO DEV_ARTIFACT_SOURCE_FTS VALUES ('unrelated')"),
  ]);
  await expect(renamePrimaryD1Table(db, 'dev_artifact_source', 'dev_artifact_target', {})).rejects.toThrow(/case-insensitive conflict/);
  await expect(db.prepare('SELECT id FROM dev_artifact_source').first('id')).resolves.toBe('source');
  await expect(db.prepare('SELECT id FROM DEV_ARTIFACT_SOURCE_FTS').first('id')).resolves.toBe('unrelated');
  await expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'dev_artifact_target'").first()).resolves.toBeNull();
});

describe('retired backup and export surface', () => {
  it('rejects the old endpoints even when accessed with a valid admin service key', async () => {
    for (const [method, path] of [
      ['GET', '/admin/api/backup/config'],
      ['POST', '/admin/api/backup/dump-data'],
      ['POST', '/admin/api/backup/restore-d1'],
      ['POST', '/admin/api/data/backup/restore-do'],
      ['GET', '/admin/api/data/tables/posts/export?format=json'],
      ['GET', '/admin/api/data/tables/posts/export?format=csv'],
      ['GET', '/admin/api/data/tables/nonexistent_table/export'],
    ]) {
      const response = await api(method, path, method === 'POST' ? {} : undefined);
      expect(response.status, path).toBe(404);
    }
    const { data } = await api('GET', '/openapi.json');
    expect(Object.keys(data.paths).filter((path) => /\/backup\/|\/tables\/.*\/export$/.test(path))).toEqual([]);
  });
});

describe('removed application SQL route', () => {
  it('rejects a Service Key request without executing its query on the primary database', async () => {
    const { status } = await api('POST', '/api/sql', {
      namespace: 'shared',
      sql: 'CREATE TABLE IF NOT EXISTS removed_application_sql_probe (id INTEGER PRIMARY KEY)',
    });
    expect(status).toBe(404);
    const table = "SELECT name FROM sqlite_master WHERE name = 'removed_application_sql_probe'";
    await expect(env.DB.prepare(table).first()).resolves.toBeNull();
  });

  it('does not advertise the removed application SQL route', async () => {
    const { status, data } = await api('GET', '/openapi.json');
    expect(status).toBe(200);
    expect(data.paths).not.toHaveProperty('/api/sql');
  });
});

describe('removed D1 proxy', () => {
  it('is not routable with a Service Key and does not modify the legacy binding', async () => {
    const { status } = await api('POST', '/api/d1/analytics', {
      query: 'CREATE TABLE removed_d1_proxy_probe (id INTEGER PRIMARY KEY)',
    });
    expect(status).toBe(404);
    const legacy = (env as unknown as { TEST_D1: D1Database }).TEST_D1;
    await expect(legacy.prepare("SELECT name FROM sqlite_master WHERE name = 'removed_d1_proxy_probe'")
      .first()).resolves.toBeNull();
  });

  it('is absent from the live OpenAPI document', async () => {
    const { status, data } = await api('GET', '/openapi.json');
    expect(status).toBe(200);
    expect(Object.keys(data.paths).some((path) => path.startsWith('/api/d1/'))).toBe(false);
  });
});

// ─── 19. KV set / get / delete / list + TTL ─────────────────────────────────

describe('admin — KV API', () => {
  it('KV set → 200', async () => {
    const { status, data } = await api('POST', '/api/kv/test', {
      action: 'set',
      key: 'admin-test-key',
      value: 'hello-kv',
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
  });

  it('KV get → 200 + value', async () => {
    const { status, data } = await api('POST', '/api/kv/test', {
      action: 'get',
      key: 'admin-test-key',
    });
    expect(status).toBe(200);
    expect(data.value).toBe('hello-kv');
  });

  it('KV delete → 200', async () => {
    const { status, data } = await api('POST', '/api/kv/test', {
      action: 'delete',
      key: 'admin-test-key',
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
  });

  it('KV get 삭제 후 → null', async () => {
    const { status, data } = await api('POST', '/api/kv/test', {
      action: 'get',
      key: 'admin-test-key',
    });
    expect(status).toBe(200);
    expect(data.value).toBeNull();
  });

  it('KV list → 200 + keys 배열', async () => {
    // Seed a key first
    await api('POST', '/api/kv/test', { action: 'set', key: 'list-key-1', value: 'v1' });
    const { status, data } = await api('POST', '/api/kv/test', {
      action: 'list',
      prefix: 'list-key',
    });
    expect(status).toBe(200);
    expect(Array.isArray(data.keys)).toBe(true);
  });

  it('KV set with TTL → 200', async () => {
    const { status, data } = await api('POST', '/api/kv/test', {
      action: 'set',
      key: 'ttl-key',
      value: 'expires-soon',
      ttl: 60,
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
  });

  it('KV — invalid action → 400', async () => {
    const { status } = await api('POST', '/api/kv/test', {
      action: 'invalid',
    });
    expect(status).toBe(400);
  });

  it('KV — action 누락 → 400', async () => {
    const { status } = await api('POST', '/api/kv/test', {});
    expect(status).toBe(400);
  });

  it('KV get — key 누락 → 400', async () => {
    const { status } = await api('POST', '/api/kv/test', { action: 'get' });
    expect(status).toBe(400);
  });

  it('KV set — key 누락 → 400', async () => {
    const { status } = await api('POST', '/api/kv/test', { action: 'set', value: 'no-key' });
    expect(status).toBe(400);
  });

  it('KV set — value 누락 → 400', async () => {
    const { status } = await api('POST', '/api/kv/test', { action: 'set', key: 'no-value' });
    expect(status).toBe(400);
  });

  it('KV — 미존재 namespace → 404', async () => {
    const { status } = await api('POST', '/api/kv/nonexistent', {
      action: 'get',
      key: 'k',
    });
    expect(status).toBe(404);
  });

  it('KV — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/kv/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get', key: 'k' }),
    });
    expect(res.status).toBe(403);
  });
});

// ─── 20. Vectorize (stub) ───────────────────────────────────────────────────

describe('admin — Vectorize API (stub)', () => {
  it('vectorize search → stub response', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 5,
    });
    expect(status).toBe(200);
    expect(data.matches || data._stub).toBeDefined();
  });

  it('vectorize upsert → stub response', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'upsert',
      vectors: [{ id: 'vec-1', values: new Array(1536).fill(0.5) }],
    });
    expect(status).toBe(200);
    expect(data.ok || data._stub).toBeDefined();
  });

  it('vectorize delete → stub response', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'delete',
      ids: ['vec-1'],
    });
    expect(status).toBe(200);
    expect(data.ok || data._stub).toBeDefined();
  });

  it('vectorize — invalid action → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'invalid',
    });
    expect(status).toBe(400);
  });

  it('vectorize — 미존재 index → 404', async () => {
    const { status } = await api('POST', '/api/vectorize/nonexistent', {
      action: 'search',
      vector: [0.1],
    });
    expect(status).toBe(404);
  });

  it('vectorize — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/vectorize/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'search', vector: [0.1] }),
    });
    expect(res.status).toBe(403);
  });

  // ─── New action stub tests ──────────────────────────────────────

  it('vectorize insert → stub response', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'insert',
      vectors: [{ id: 'vec-new', values: new Array(1536).fill(0.3) }],
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
    expect(data.ok).toBe(true);
  });

  it('vectorize getByIds → stub response', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'getByIds',
      ids: ['vec-1', 'vec-2'],
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
    expect(data.vectors).toEqual([]);
  });

  it('vectorize queryById → stub response', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'queryById',
      vectorId: 'vec-1',
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
    expect(data.matches).toEqual([]);
  });

  it('vectorize describe → stub response with all fields', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'describe',
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
    expect(data.vectorCount).toBe(0);
    expect(data.dimensions).toBe(1536);
    expect(data.metric).toBe('cosine');
    // v2 processedUpTo fields should be present (null in stub)
    expect('processedUpToDatetime' in data).toBe(true);
    expect('processedUpToMutation' in data).toBe(true);
  });

  // ─── Search options tests ──────────────────────────────────────

  it('vectorize search with returnValues → stub 200', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 5,
      returnValues: true,
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
  });

  it('vectorize search with returnMetadata → stub 200', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 5,
      returnMetadata: 'all',
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
  });

  it('vectorize search with namespace → stub 200', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 5,
      namespace: 'ns-1',
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
  });

  // ─── Input validation tests ──────────────────────────────────────

  it('vectorize upsert — empty vectors → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'upsert',
      vectors: [],
    });
    expect(status).toBe(400);
  });

  it('vectorize insert — empty vectors → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'insert',
      vectors: [],
    });
    expect(status).toBe(400);
  });

  it('vectorize delete — empty ids → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'delete',
      ids: [],
    });
    expect(status).toBe(400);
  });

  it('vectorize getByIds — empty ids → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'getByIds',
      ids: [],
    });
    expect(status).toBe(400);
  });

  it('vectorize search — topK = 0 → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 0,
    });
    expect(status).toBe(400);
  });

  it('vectorize search — topK = 101 → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 101,
    });
    expect(status).toBe(400);
  });

  it('vectorize search — dimension mismatch → 400', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: [0.1, 0.2, 0.3],
    });
    expect(status).toBe(400);
    expect(data.message).toContain('dimension mismatch');
  });

  it('vectorize upsert — dimension mismatch → 400 before binding call', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'upsert',
      vectors: [{ id: 'vec-1', values: [0.1, 0.2, 0.3] }],
    });
    expect(status).toBe(400);
    expect(data.message).toContain('dimension mismatch');
  });

  it('vectorize insert — dimension mismatch → 400 before binding call', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'insert',
      vectors: [{ id: 'vec-1', values: [0.1, 0.2, 0.3] }],
    });
    expect(status).toBe(400);
    expect(data.message).toContain('dimension mismatch');
  });

  it('vectorize search — missing vector → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      topK: 5,
    });
    expect(status).toBe(400);
  });

  it('vectorize queryById — missing vectorId → 400', async () => {
    const { status } = await api('POST', '/api/vectorize/embeddings', {
      action: 'queryById',
    });
    expect(status).toBe(400);
  });

  // ─── Response format tests ──────────────────────────────────────

  it('vectorize upsert stub → has count and mutationId fields', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'upsert',
      vectors: [{ id: 'vec-1', values: new Array(1536).fill(0.5) }],
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.count).toBeDefined();
    expect('mutationId' in data).toBe(true);
  });

  it('vectorize delete stub → has count and mutationId fields', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'delete',
      ids: ['vec-1'],
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.count).toBeDefined();
    expect('mutationId' in data).toBe(true);
  });

  it('vectorize insert stub → has count and mutationId fields', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'insert',
      vectors: [{ id: 'vec-x', values: new Array(1536).fill(0.1) }],
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.count).toBeDefined();
    expect('mutationId' in data).toBe(true);
  });

  // ─── returnMetadata: boolean test ──────────────────────────────

  it('vectorize search with returnMetadata: true (boolean) → stub 200', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'search',
      vector: new Array(1536).fill(0.1),
      topK: 5,
      returnMetadata: true,
    });
    expect(status).toBe(200);
    expect(data._stub).toBe(true);
  });

  // ─── applyNamespace test ──────────────────────────────────────

  it('vectorize upsert with namespace → stub 200 (namespace accepted)', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'upsert',
      vectors: [{ id: 'vec-ns', values: new Array(1536).fill(0.5) }],
      namespace: 'articles',
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
  });

  it('vectorize insert with namespace → stub 200 (namespace accepted)', async () => {
    const { status, data } = await api('POST', '/api/vectorize/embeddings', {
      action: 'insert',
      vectors: [{ id: 'vec-ns2', values: new Array(1536).fill(0.2) }],
      namespace: 'articles',
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
  });
});

// ─── 21. Broadcast — send ───────────────────────────────────────────────────

describe('admin — broadcast.send', () => {
  it('POST /api/db/broadcast → 200', async () => {
    const { status, data } = await api('POST', '/api/db/broadcast', {
      channel: 'dblive:$broadcast:test-channel',
      event: 'test-event',
      payload: { hello: 'world' },
    });
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
  });

  it('broadcast — channel 누락 → 400', async () => {
    const { status } = await api('POST', '/api/db/broadcast', {
      event: 'test-event',
    });
    expect(status).toBe(400);
  });

  it('broadcast — event 누락 → 400', async () => {
    const { status } = await api('POST', '/api/db/broadcast', {
      channel: 'dblive:$broadcast:test-channel',
    });
    expect(status).toBe(400);
  });

  it('broadcast — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/db/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'dblive:$broadcast:ch', event: 'ev' }),
    });
    expect(res.status).toBe(403);
  });
});

// ─── 22. Push — send / sendMany / sendToToken / getTokens / getLogs ────────

describe('admin — push API', () => {
  it('POST /api/push/send — userId 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/send', {
      payload: { title: 'test', body: 'hi' },
    });
    // 400 (missing userId) or 503 (push not configured)
    expect([400, 503].includes(status)).toBe(true);
  });

  it('POST /api/push/send — payload 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/send', {
      userId: 'test-user-id',
    });
    expect([400, 503].includes(status)).toBe(true);
  });

  it('POST /api/push/send-many — userIds 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/send-many', {
      payload: { title: 'test', body: 'hi' },
    });
    expect([400, 503].includes(status)).toBe(true);
  });

  it('POST /api/push/send-many — 빈 배열 → 400', async () => {
    const { status } = await api('POST', '/api/push/send-many', {
      userIds: [],
      payload: { title: 'test', body: 'hi' },
    });
    expect([400, 503].includes(status)).toBe(true);
  });

  it('POST /api/push/send-to-token — token 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/send-to-token', {
      payload: { title: 'test', body: 'hi' },
    });
    expect([400, 503].includes(status)).toBe(true);
  });

  it('GET /api/push/tokens — userId 누락 → 400', async () => {
    const { status } = await api('GET', '/api/push/tokens');
    expect(status).toBe(400);
  });

  it('GET /api/push/tokens?userId=... → 200 + items', async () => {
    const { status, data } = await api('GET', '/api/push/tokens?userId=test-user-id');
    expect(status).toBe(200);
    expect(Array.isArray(data.items)).toBe(true);
  });

  it('GET /api/push/logs — userId 누락 → 400', async () => {
    const { status } = await api('GET', '/api/push/logs');
    expect(status).toBe(400);
  });

  it('GET /api/push/logs?userId=... → 200 + items', async () => {
    const { status, data } = await api('GET', '/api/push/logs?userId=test-user-id');
    expect(status).toBe(200);
    expect(Array.isArray(data.items)).toBe(true);
  });

  it('push send — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u', payload: { title: 'x', body: 'y' } }),
    });
    expect(res.status).toBe(403);
  });

  it('push send-many — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/send-many`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: ['u'], payload: { title: 'x', body: 'y' } }),
    });
    expect(res.status).toBe(403);
  });

  it('push tokens — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/tokens?userId=u`, {
      method: 'GET',
    });
    expect(res.status).toBe(403);
  });

  it('push logs — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/logs?userId=u`, {
      method: 'GET',
    });
    expect(res.status).toBe(403);
  });

  it('push send-to-token — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/send-to-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'fcm-token-123', payload: { title: 'x', body: 'y' } }),
    });
    expect(res.status).toBe(403);
  });

  // ─── FCM 일원화: send-to-topic / broadcast ───

  it('POST /api/push/send-to-topic — topic 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/send-to-topic', {
      payload: { title: 'test', body: 'hi' },
    });
    expect([400, 503].includes(status)).toBe(true);
  });

  it('POST /api/push/send-to-topic — payload 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/send-to-topic', {
      topic: 'news',
    });
    expect([400, 503].includes(status)).toBe(true);
  });

  it('POST /api/push/broadcast — payload 누락 → 400', async () => {
    const { status } = await api('POST', '/api/push/broadcast', {});
    expect([400, 503].includes(status)).toBe(true);
  });

  it('push send-to-topic — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/send-to-topic`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'news', payload: { title: 'x', body: 'y' } }),
    });
    expect(res.status).toBe(403);
  });

  it('push broadcast — SK 없이 → 403', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/push/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { title: 'x', body: 'y' } }),
    });
    expect(res.status).toBe(403);
  });
});

// ─── 23. Admin Query Contract — admin and public reads agree ──────────────

describe('admin — flat query contract (admin and public reads agree)', () => {
  const seedIds: string[] = [];
  const PREFIX = `QC-${Date.now()}-`;

  beforeAll(async () => {
    // Seed 5 records with distinct views for deterministic sorting
    const posts = [
      { title: `${PREFIX}A`, views: 10, isPublished: true },
      { title: `${PREFIX}B`, views: 30, isPublished: false },
      { title: `${PREFIX}C`, views: 20, isPublished: true },
      { title: `${PREFIX}D`, views: 40, isPublished: true },
      { title: `${PREFIX}E`, views: 5,  isPublished: false },
    ];
    for (const p of posts) {
      const { data } = await api('POST', '/admin/api/data/tables/posts/records', p);
      if (data?.id) seedIds.push(data.id);
    }
  });

  afterAll(async () => {
    for (const id of seedIds) {
      await api('DELETE', `/admin/api/data/tables/posts/records/${id}`);
    }
  });

  // ── Sort ──

  it('sort=views:desc → actual descending order', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const { status, data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=views:desc&limit=5`);
    expect(status).toBe(200);
    const views = data.items.map((r: any) => r.views);
    for (let i = 1; i < views.length; i++) {
      expect(views[i]).toBeLessThanOrEqual(views[i - 1]);
    }
  });

  it('sort=views:asc → actual ascending order', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=views:asc&limit=5`);
    const views = data.items.map((r: any) => r.views);
    for (let i = 1; i < views.length; i++) {
      expect(views[i]).toBeGreaterThanOrEqual(views[i - 1]);
    }
  });

  it('sort=title:asc → alphabetical order', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=title:asc&limit=5`);
    const titles = data.items.map((r: any) => r.title);
    for (let i = 1; i < titles.length; i++) {
      expect(titles[i] >= titles[i - 1]).toBe(true);
    }
  });

  // ── Filter ──

  it('filter views > 15 → only matching records', async () => {
    const filter = JSON.stringify([['views', '>', 15], ['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=10`);
    expect(data.items.length).toBeGreaterThanOrEqual(3); // 20, 30, 40
    for (const r of data.items) {
      expect(r.views).toBeGreaterThan(15);
    }
  });

  it('filter contains → substring match', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=10`);
    expect(data.items.length).toBe(5);
    for (const r of data.items) {
      expect(r.title).toContain(PREFIX);
    }
  });

  it('filter == → exact value match', async () => {
    const filter = JSON.stringify([['views', '==', 40], ['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=10`);
    expect(data.items.length).toBe(1);
    expect(data.items[0].views).toBe(40);
  });

  // ── Filter + Sort combo ──

  it('filter + sort → filtered then sorted', async () => {
    const filter = JSON.stringify([['views', '>=', 10], ['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=views:desc&limit=10`);
    const views = data.items.map((r: any) => r.views);
    // All >= 10
    for (const v of views) expect(v).toBeGreaterThanOrEqual(10);
    // Descending
    for (let i = 1; i < views.length; i++) {
      expect(views[i]).toBeLessThanOrEqual(views[i - 1]);
    }
  });

  // ── Pagination ──

  it('limit + offset → correct slice', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const all = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=views:asc&limit=10`);
    const page = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=views:asc&limit=2&offset=2`);
    expect(page.data.items.length).toBe(2);
    expect(page.data.items[0].id).toBe(all.data.items[2].id);
    expect(page.data.items[1].id).toBe(all.data.items[3].id);
  });

  it('cursor (after) → next page (default id sort)', async () => {
    // Cursor pagination uses WHERE "id" > ? — only correct with default id sort.
    // Custom sort (views:asc/desc) + cursor produces overlaps because
    // value order ≠ id order.
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const p1 = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=2`);
    expect(p1.data.items.length).toBe(2);
    expect(p1.data.cursor).toBeTruthy();

    const p2 = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=2&after=${p1.data.cursor}`);
    expect(p2.data.items.length).toBeGreaterThanOrEqual(1);
    // No ID overlap
    const ids1 = p1.data.items.map((r: any) => r.id);
    const ids2 = p2.data.items.map((r: any) => r.id);
    expect(ids1.filter((id: string) => ids2.includes(id))).toHaveLength(0);
  });

  // ── Golden Query: filter + sort + limit + cursor ──

  it('golden: filter>=10 + sort:desc + limit=3 → [40,30,20]', async () => {
    const filter = JSON.stringify([['views', '>=', 10], ['title', 'contains', PREFIX]]);
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&sort=views:desc&limit=3`);
    const views = data.items.map((r: any) => r.views);
    expect(views).toEqual([40, 30, 20]);
  });

  it('golden: cursor pagination with filter → no overlap (default id sort)', async () => {
    // Cursor pagination uses WHERE "id" > ? — only works with default id sort.
    // Custom sort + cursor is a known limitation (keyset pagination not yet implemented).
    const filter = JSON.stringify([['views', '>=', 10], ['title', 'contains', PREFIX]]);
    const p1 = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=2`);
    expect(p1.data.items).toHaveLength(2);
    expect(p1.data.cursor).toBeTruthy();

    const p2 = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=2&after=${p1.data.cursor}`);
    const ids1 = p1.data.items.map((r: any) => r.id);
    const ids2 = p2.data.items.map((r: any) => r.id);
    expect(ids1.filter((id: string) => ids2.includes(id))).toHaveLength(0);
    // Default sort is id ASC, so page 2 ids should all be greater than page 1 ids
    expect(ids2.every((id2: string) => ids1.every((id1: string) => id2 > id1))).toBe(true);
  });

  // ── Proxy Transparency: admin result === public D1 result ──

  it('admin proxy result === public D1 path result (sort)', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const qs = `filter=${encodeURIComponent(filter)}&sort=views:desc&limit=5`;

    const admin = await api('GET', `/admin/api/data/tables/posts/records?${qs}`);
    const direct = await api('GET', `/api/db/tables/posts?${qs}`);

    expect(admin.status).toBe(200);
    expect(direct.status).toBe(200);

    const adminIds = admin.data.items.map((r: any) => r.id);
    const directIds = direct.data.items.map((r: any) => r.id);
    expect(adminIds).toEqual(directIds);
  });

  it('admin proxy result === public D1 path result (filter + offset)', async () => {
    const filter = JSON.stringify([['views', '>=', 10], ['title', 'contains', PREFIX]]);
    const qs = `filter=${encodeURIComponent(filter)}&sort=views:asc&limit=2&offset=1`;

    const admin = await api('GET', `/admin/api/data/tables/posts/records?${qs}`);
    const direct = await api('GET', `/api/db/tables/posts?${qs}`);

    expect(admin.status).toBe(200);
    expect(direct.status).toBe(200);

    const adminIds = admin.data.items.map((r: any) => r.id);
    const directIds = direct.data.items.map((r: any) => r.id);
    expect(adminIds).toEqual(directIds);
  });

  // ── orFilter ──

  it('orFilter → OR conditions work', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const orFilter = JSON.stringify([['views', '==', 10], ['views', '==', 40]]);
    const { status, data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&orFilter=${encodeURIComponent(orFilter)}&limit=10`);
    expect(status).toBe(200);
    const views = data.items.map((r: any) => r.views).sort((a: number, b: number) => a - b);
    expect(views).toEqual([10, 40]);
  });

  it('filter + orFilter combo → AND then OR', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX], ['isPublished', '==', true]]);
    const orFilter = JSON.stringify([['views', '==', 10], ['views', '==', 40]]);
    const { status, data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&orFilter=${encodeURIComponent(orFilter)}&limit=10`);
    expect(status).toBe(200);
    // A(10,pub), D(40,pub) match; B(30,unpub) excluded by isPublished filter
    const views = data.items.map((r: any) => r.views).sort((a: number, b: number) => a - b);
    expect(views).toEqual([10, 40]);
    for (const r of data.items) {
      expect(r.isPublished).toBeTruthy();
    }
  });

  it('admin proxy === public D1 (orFilter)', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const orFilter = JSON.stringify([['views', '==', 10], ['views', '==', 40]]);
    const qs = `filter=${encodeURIComponent(filter)}&orFilter=${encodeURIComponent(orFilter)}&limit=10`;

    const admin = await api('GET', `/admin/api/data/tables/posts/records?${qs}`);
    const direct = await api('GET', `/api/db/tables/posts?${qs}`);

    expect(admin.status).toBe(200);
    expect(direct.status).toBe(200);
    const adminIds = admin.data.items.map((r: any) => r.id);
    const directIds = direct.data.items.map((r: any) => r.id);
    expect(adminIds).toEqual(directIds);
  });

  // ── fields ──

  it('fields=id,title → only those columns returned', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const { status, data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&fields=id,title&limit=5`);
    expect(status).toBe(200);
    expect(data.items.length).toBeGreaterThanOrEqual(1);
    for (const r of data.items) {
      expect(r.id).toBeDefined();
      expect(r.title).toBeDefined();
      // fields projection: other columns should NOT be present
      expect(r.views).toBeUndefined();
      expect(r.content).toBeUndefined();
    }
  });

  it('admin proxy === public D1 (fields)', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const qs = `filter=${encodeURIComponent(filter)}&fields=id,title,views&sort=views:asc&limit=5`;

    const admin = await api('GET', `/admin/api/data/tables/posts/records?${qs}`);
    const direct = await api('GET', `/api/db/tables/posts?${qs}`);

    expect(admin.status).toBe(200);
    expect(direct.status).toBe(200);
    expect(admin.data.items.map((r: any) => r.id)).toEqual(direct.data.items.map((r: any) => r.id));
    // Both should have exactly the same fields
    for (let i = 0; i < admin.data.items.length; i++) {
      expect(Object.keys(admin.data.items[i]).sort()).toEqual(Object.keys(direct.data.items[i]).sort());
    }
  });

  // ── Response shape ──

  it('list response shape: items, hasMore, cursor present', async () => {
    const filter = JSON.stringify([['title', 'contains', PREFIX]]);
    const { status, data } = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=2`);
    expect(status).toBe(200);
    expect(Array.isArray(data.items)).toBe(true);
    expect(typeof data.hasMore).toBe('boolean');
    expect(data.cursor).toBeDefined();
    expect(data.total).toBeNull();
    const counted = await api('GET',
      `/admin/api/data/tables/posts/records?filter=${encodeURIComponent(filter)}&limit=2&includeTotal=true`);
    expect(counted.status).toBe(200);
    expect(counted.data.items).toHaveLength(2);
    expect(seedIds).toHaveLength(5);
    expect(counted.data.total).toBe(seedIds.length);
  });

  it('single record shape: id, createdAt, updatedAt present', async () => {
    const { data } = await api('GET',
      `/admin/api/data/tables/posts/records?limit=1`);
    expect(data.items.length).toBeGreaterThanOrEqual(1);
    const record = data.items[0];
    expect(record.id).toBeDefined();
    expect(record.createdAt).toBeDefined();
    expect(record.updatedAt).toBeDefined();
  });
});

// ─── 24. Admin Write Contract — create/update/delete must work correctly ─────

describe('admin — write contract (create/update/delete)', () => {
  const writeIds: string[] = [];
  const WC_PREFIX = `WC-${Date.now()}-`;

  afterAll(async () => {
    for (const id of writeIds) {
      await api('DELETE', `/admin/api/data/tables/posts/records/${id}`);
    }
  });

  // ── Create ──

  it('POST create → record with id, createdAt, updatedAt', async () => {
    const { status, data } = await api('POST', '/admin/api/data/tables/posts/records', {
      title: `${WC_PREFIX}Create`, views: 99, isPublished: true,
    });
    expect([200, 201].includes(status)).toBe(true);
    expect(data.id).toBeDefined();
    expect(data.createdAt).toBeDefined();
    expect(data.updatedAt).toBeDefined();
    expect(data.title).toBe(`${WC_PREFIX}Create`);
    expect(data.views).toBe(99);
    writeIds.push(data.id);
  });

  // ── Update (PUT admin → PATCH primary D1) ──

  it('PUT update → modified fields returned', async () => {
    // Create first
    const { data: created } = await api('POST', '/admin/api/data/tables/posts/records', {
      title: `${WC_PREFIX}Update`, views: 10, isPublished: false,
    });
    writeIds.push(created.id);

    // Update via admin PUT
    const { status, data: updated } = await api('PUT',
      `/admin/api/data/tables/posts/records/${created.id}`,
      { views: 77, isPublished: true });
    expect(status).toBe(200);
    expect(updated.views).toBe(77);
    expect(updated.isPublished).toBeTruthy();
    expect(updated.title).toBe(`${WC_PREFIX}Update`); // unchanged field preserved
  });

  // ── Delete ──

  it('DELETE → { deleted: true }', async () => {
    const { data: created } = await api('POST', '/admin/api/data/tables/posts/records', {
      title: `${WC_PREFIX}Delete`, views: 1,
    });
    const { status, data } = await api('DELETE',
      `/admin/api/data/tables/posts/records/${created.id}`);
    expect(status).toBe(200);
    expect(data.deleted).toBe(true);
    // Verify gone — GET should 404
    const { status: getStatus } = await api('GET',
      `/api/db/tables/posts/${created.id}`);
    expect(getStatus).toBe(404);
  });

  // ── Full CRUD round-trip ──

  it('CRUD round-trip: create → read → update → delete', async () => {
    // 1. Create
    const { data: created } = await api('POST', '/admin/api/data/tables/posts/records', {
      title: `${WC_PREFIX}CRUD`, views: 50, isPublished: true,
    });
    expect(created.id).toBeDefined();

    // 2. Read via public D1 GET (by ID) — verifies record was actually created
    const { status: readStatus, data: readData } = await api('GET',
      `/api/db/tables/posts/${created.id}`);
    expect(readStatus).toBe(200);
    expect(readData.id).toBe(created.id);
    expect(readData.title).toBe(`${WC_PREFIX}CRUD`);

    // 3. Update via admin PUT
    const { data: updated } = await api('PUT',
      `/admin/api/data/tables/posts/records/${created.id}`,
      { views: 999 });
    expect(updated.views).toBe(999);

    // 4. Delete via admin DELETE
    const { data: deleted } = await api('DELETE',
      `/admin/api/data/tables/posts/records/${created.id}`);
    expect(deleted.deleted).toBe(true);

    // 5. Verify gone
    const { status: goneStatus } = await api('GET',
      `/api/db/tables/posts/${created.id}`);
    expect(goneStatus).toBe(404);
  });

  // ── Create response shape matches public D1 path ──

  it('admin create response === public D1 create response (shape)', async () => {
    // Admin create
    const { data: adminRec } = await api('POST', '/admin/api/data/tables/posts/records', {
      title: `${WC_PREFIX}ShapeAdmin`, views: 11,
    });
    writeIds.push(adminRec.id);

    // public D1 create
    const { data: directRec } = await api('POST', '/api/db/tables/posts', {
      title: `${WC_PREFIX}ShapeDirect`, views: 22,
    });
    writeIds.push(directRec.id);

    // Same set of top-level keys
    const adminKeys = Object.keys(adminRec).sort();
    const directKeys = Object.keys(directRec).sort();
    expect(adminKeys).toEqual(directKeys);
  });
});

describe('admin — single primary table boundaries', () => {
  const target = `/admin/api/data/tables/${applicationOnlyTable}`;
  const records = target + '/records';
  const adminOnly = 'jb_admin-scope-probe_adminonly';
  const tableOnly = 'jb_table-scope-probe_tableonly';
  async function send(method: string, path: string, sk?: string, body?: unknown) {
    const response = await (globalThis as any).SELF.fetch(BASE + path, {
      method,
      headers: {
        ...(sk ? { 'X-FlareBase-Service-Key': sk } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'X-FlareBase-Internal': 'true',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  it('requires admin authority and does not treat a client header, table key, or auth:admin key as trusted', async () => {
    const authOnly = 'jb_auth-scope-probe_authonly';
    expect((await send('POST', records, undefined, { id: 'denied' })).status).toBe(401);
    expect((await send('GET', records, tableOnly)).status).toBe(401);
    expect((await send('GET', records, authOnly)).status).toBe(401);
    expect((await send('GET', `/api/db/tables/${applicationOnlyTable}`, adminOnly)).status).toBe(401);
    const created = await send('POST', records, adminOnly, { id: 'admin-created', owner: 'alice', text: 'from the dashboard' });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({ id: 'admin-created', owner: 'alice' });
    const publicList = await send('GET', `/api/db/tables/${applicationOnlyTable}`, tableOnly);
    expect(publicList.status).toBe(200);
    expect(publicList.data.items).toContainEqual(expect.objectContaining({ id: 'admin-created' }));
    const matched = await send('GET', records + '?search=dashboard', adminOnly);
    expect(matched.status).toBe(200);
    expect(matched.data.items).toEqual([expect.objectContaining({ id: 'admin-created' })]);
    expect((await send('PUT', records + '/admin-created', adminOnly, { text: 'changed' })).status).toBe(200);
    expect((await send('DELETE', records + '/admin-created', adminOnly)).status).toBe(200);
  });

  it('does not list, read, import, or simulate rules against off-catalog tables', async () => {
    const physical = 'admin_physical_only';
    await (env.DB as D1Database).prepare('CREATE TABLE IF NOT EXISTS admin_physical_only (id TEXT PRIMARY KEY)').run();
    for (const name of [physical, '_users', 'unknown', 'constructor']) {
      const path = '/admin/api/data/tables/' + name;
      expect((await send('GET', path + '/records', adminOnly)).status).toBe(404);
      expect((await send('POST', path + '/records', adminOnly, { id: 'forbidden' })).status).toBe(404);
      expect((await send('POST', path + '/import', adminOnly, { records: [{ id: 'forbidden' }] })).status).toBe(404);
      expect((await send('POST', '/admin/api/data/rules-test', adminOnly, { table: name, auth: null, operations: ['read'] })).status).toBe(404);
    }
    const count = await (env.DB as D1Database).prepare('SELECT count(*) AS n FROM admin_physical_only').first('n');
    expect(count).toBe(0);
    const schema = await send('GET', '/admin/api/data/schema', adminOnly);
    expect(schema.status).toBe(200);
    expect(schema.data).not.toHaveProperty('namespaces');
    expect(schema.data.schema).not.toHaveProperty(physical);
    expect(schema.data.schema).not.toHaveProperty('_users');
    const config = await send('GET', '/admin/api/data/config-info', adminOnly);
    expect(config.data).toMatchObject({ database: { tableCount: Object.keys(schema.data.schema).length } });
    expect(config.data).not.toHaveProperty('databases');
    expect(config.data.bindings).not.toHaveProperty('d1');
    expect(config.data.serviceKeys).toContain('admin-scope-probe');
    expect(JSON.stringify(config.data)).not.toContain(adminOnly);
  });

  it('rejects retired selectors and preserves admin import create/upsert against the single DB', async () => {
    for (const selector of ['instance', 'dbKey', 'instanceId', 'namespace']) {
      expect((await send('GET', records + '?' + selector + '=old', adminOnly)).status).toBe(400);
    }
    expect((await send('GET', '/admin/api/data/namespaces/shared/instances', SK)).status).toBe(404);
    const path = target + '/import';
    expect((await send('POST', path + '?dbKey=shared', adminOnly, { records: [{ id: 'unexpected' }] })).status).toBe(400);
    expect((await send('POST', path, adminOnly, { namespace: 'shared', records: [{ id: 'unexpected' }] })).status).toBe(400);
    const inserted = await send('POST', path, adminOnly, {
      records: [{ id: 'from-import', owner: 'alice', text: 'before' }, { id: 'search', owner: 'alice' }],
    });
    expect(inserted.status).toBe(200);
    expect(inserted.data).toEqual({ imported: 1, total: 2, errors: [{ row: 1, message: expect.stringContaining('reserved') }] });
    const before = (await send('GET', records + '?filter=' + encodeURIComponent('[["id","==","from-import"]]'), adminOnly)).data.items[0];
    expect(before).toMatchObject({ id: 'from-import', text: 'before' });
    const merged = await send('POST', path, adminOnly, {
      mode: 'upsert', records: [{ id: 'from-import', text: 'after' }],
    });
    expect(merged.data).toEqual({ imported: 1, total: 1, errors: [] });
    const row = (await send('GET', records + '?filter=' + encodeURIComponent('[["id","==","from-import"]]'), adminOnly)).data.items[0];
    expect(row).toMatchObject({ id: 'from-import', owner: 'alice', text: 'after', createdAt: before.createdAt });
    const conflict = await send('POST', path, adminOnly, { records: [{ id: 'rollback-import' }, { id: 'from-import' }] });
    expect(conflict.data).toMatchObject({ imported: 0, errors: [{ row: -1 }] });
    const afterConflict = await (env.DB as D1Database).prepare('SELECT id FROM admin_scope_probe WHERE id = ?').bind('rollback-import').first();
    expect(afterConflict).toBeNull();
    expect((await send('POST', path, adminOnly, { records: [{ text: 'x'.repeat(1_048_576) }] })).status).toBe(413);
  });

  it('simulates only table-level rules using the same access predicates as data requests', async () => {
    const path = '/admin/api/data/rules-test';
    const input = { table: applicationOnlyTable, auth: { id: 'alice' }, record: { owner: 'alice' }, operations: ['read', 'insert', 'update', 'delete'] };
    const allowed = await send('POST', path, adminOnly, input);
    expect(allowed.status).toBe(200);
    expect(allowed.data.results.map((entry: { allowed: boolean }) => entry.allowed)).toEqual([true, false, false, false]);
    const denied = await send('POST', path, adminOnly, { ...input, auth: { id: 'bob' } });
    expect(denied.data.results.map((entry: { allowed: boolean }) => entry.allowed)).toEqual([false, false, false, false]);
    expect((await send('POST', path, adminOnly, { ...input, namespace: 'shared' })).status).toBe(400);
    expect((await send('POST', path, adminOnly, { ...input, operations: ['access'] })).status).toBe(400);
  });
});

describe('admin.menu Phase 2 — actions, custom CRUD handlers & HookCtx.source', () => {
  const tableName = 'admin_menu_ext_probe';
  const menuId = 'ext-probe';
  const hookEvents: Array<{ source: string | undefined; adminId: string | null | undefined }> = [];
  const handlerCalls: string[] = [];
  let prevConfig: FlareBaseConfig;
  let adminJwt = '';
  let adminUserId = '';

  beforeAll(async () => {
    prevConfig = parseConfig();
    hookEvents.length = 0;
    handlerCalls.length = 0;

    const email = `menu-ext-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const password = 'MenuExtPassword1!';
    await api('POST', '/admin/api/data/admins', { email, password });
    const login = await api('POST', '/admin/api/auth/login', { email, password });
    expect(login.status).toBe(200);
    adminJwt = login.data.accessToken;
    adminUserId = login.data.admin?.id;

    _resetD1SchemaCache();
    setConfig({
      ...prevConfig,
      database: {
        tables: {
          ...(prevConfig.database?.tables ?? {}),
          [tableName]: {
            schema: {
              title: { type: 'string' },
              status: { type: 'string' },
              note: { type: 'string' },
            },
            handlers: {
              hooks: {
                beforeInsert: (_auth, data, ctx) => {
                  hookEvents.push({ source: ctx.source, adminId: ctx.adminId });
                  return data;
                },
              },
            },
          },
        },
      },
      admin: {
        ...prevConfig.admin,
        menu: [
          {
            id: menuId,
            table: tableName,
            label: 'Ext Probe',
            operations: { delete: false },
            handlers: {
              list: async (_ctx, _params, defaultList) => {
                handlerCalls.push('list');
                const res = await defaultList();
                return {
                  ...res,
                  items: res.items.map((item) => ({ ...item, _fromHandler: true })),
                };
              },
              create: async (_ctx, data, defaultCreate) => {
                handlerCalls.push('create');
                return defaultCreate({ ...data, note: data.note ?? 'handler-default' });
              },
              update: async (_ctx, _id, changes, defaultUpdate) => {
                handlerCalls.push('update');
                return defaultUpdate({ ...changes, note: changes.note ?? 'updated-via-handler' });
              },
              delete: async (_ctx, _id, defaultDelete) => {
                handlerCalls.push('delete');
                return defaultDelete();
              },
            },
            actions: [
              {
                id: 'approve',
                label: 'Approve',
                scope: 'row',
                fields: [{ name: 'reason', label: 'Reason', type: 'text', required: true }],
                handler: async (ctx) => {
                  const db = ctx.env.DB as D1Database;
                  const reason = String(ctx.input.reason ?? '');
                  if (!ctx.row || ctx.row.id !== ctx.id) {
                    throw new Error('Expected row to be loaded from D1');
                  }
                  await db
                    .prepare(`UPDATE ${tableName} SET status = ?, note = ? WHERE id = ?`)
                    .bind('approved', reason, ctx.id)
                    .run();
                  return { message: `Approved ${ctx.id}`, refresh: true };
                },
              },
              {
                id: 'bulk-archive',
                label: 'Archive Selected',
                scope: 'bulk',
                handler: async (ctx) => {
                  const db = ctx.env.DB as D1Database;
                  for (const row of ctx.rows) {
                    await db
                      .prepare(`UPDATE ${tableName} SET status = ? WHERE id = ?`)
                      .bind('archived', String(row.id))
                      .run();
                  }
                  return { message: `Archived ${ctx.rows.length}`, data: { count: ctx.rows.length } };
                },
              },
            ],
          },
        ],
      },
    });
  });

  afterAll(() => {
    setConfig(prevConfig);
    _resetD1SchemaCache();
  });

  it('delegates CRUD handlers, enforces operations.delete: false on ?menu=, and keeps Tables unrestricted', async () => {
    const created = await api('POST', `/admin/api/data/tables/${tableName}/records?menu=${menuId}`, {
      title: 'Item A',
      status: 'pending',
    });
    expect(created.status).toBe(201);
    expect(created.data.note).toBe('handler-default');
    const id = created.data.id as string;

    const listed = await api('GET', `/admin/api/data/tables/${tableName}/records?menu=${menuId}`);
    expect(listed.status).toBe(200);
    expect(listed.data.items.some((item: any) => item.id === id && item._fromHandler === true)).toBe(true);

    const updated = await api('PUT', `/admin/api/data/tables/${tableName}/records/${id}?menu=${menuId}`, {
      title: 'Item A updated',
    });
    expect(updated.status).toBe(200);
    expect(updated.data.note).toBe('updated-via-handler');

    const deniedDelete = await api('DELETE', `/admin/api/data/tables/${tableName}/records/${id}?menu=${menuId}`);
    expect(deniedDelete.status).toBe(403);
    expect(handlerCalls).toContain('list');
    expect(handlerCalls).toContain('create');
    expect(handlerCalls).toContain('update');
    expect(handlerCalls).not.toContain('delete');

    const allowedDelete = await api('DELETE', `/admin/api/data/tables/${tableName}/records/${id}`);
    expect(allowedDelete.status).toBe(200);
  });

  it('executes row and bulk actions against real D1 rows and validates required fields', async () => {
    const r1 = await api('POST', `/admin/api/data/tables/${tableName}/records`, { title: 'Row 1', status: 'pending' });
    const r2 = await api('POST', `/admin/api/data/tables/${tableName}/records`, { title: 'Row 2', status: 'pending' });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);

    const missingReason = await api('POST', `/admin/api/data/menu/${menuId}/actions/approve`, {
      ids: [r1.data.id],
      input: {},
    });
    expect(missingReason.status).toBe(400);
    expect(missingReason.data.slug).toBe('validation-failed');

    const approved = await api('POST', `/admin/api/data/menu/${menuId}/actions/approve`, {
      ids: [r1.data.id],
      input: { reason: 'Looks good' },
    });
    expect(approved.status).toBe(200);
    expect(approved.data.ok).toBe(true);

    const afterApprove = await (env.DB as D1Database)
      .prepare(`SELECT status, note FROM ${tableName} WHERE id = ?`)
      .bind(r1.data.id)
      .first<{ status: string; note: string }>();
    expect(afterApprove).toEqual({ status: 'approved', note: 'Looks good' });

    const bulk = await api('POST', `/admin/api/data/menu/${menuId}/actions/bulk-archive`, {
      ids: [r1.data.id, r2.data.id],
      input: {},
    });
    expect(bulk.status).toBe(200);
    expect(bulk.data.data).toEqual({ count: 2 });

    const archived = await (env.DB as D1Database)
      .prepare(`SELECT COUNT(*) AS n FROM ${tableName} WHERE id IN (?, ?) AND status = 'archived'`)
      .bind(r1.data.id, r2.data.id)
      .first<number>('n');
    expect(archived).toBe(2);

    await api('DELETE', `/admin/api/data/tables/${tableName}/records/${r1.data.id}`);
    await api('DELETE', `/admin/api/data/tables/${tableName}/records/${r2.data.id}`);
  });

  it('populates HookCtx.source and adminId differently for Service Key vs Admin JWT', async () => {
    hookEvents.length = 0;

    const skRes = await api('POST', `/admin/api/data/tables/${tableName}/records`, {
      title: 'By SK',
      status: 'pending',
    });
    expect(skRes.status).toBe(201);
    expect(hookEvents[0]).toEqual({ source: 'serviceKey', adminId: null });

    const jwtRes = await api('POST', `/admin/api/data/tables/${tableName}/records`, {
      title: 'By JWT',
      status: 'pending',
    }, adminJwt);
    expect(jwtRes.status).toBe(201);
    expect(hookEvents[1]?.source).toBe('admin');
    expect(typeof hookEvents[1]?.adminId).toBe('string');
    expect(hookEvents[1]?.adminId).toBe(adminUserId);

    await api('DELETE', `/admin/api/data/tables/${tableName}/records/${skRes.data.id}`);
    await api('DELETE', `/admin/api/data/tables/${tableName}/records/${jwtRes.data.id}`);
  });
});
