import { describe, expect, it, vi } from 'vitest';
import { CookieTokenManager } from '../ssr/src/cookie-token-manager.js';

function encodeBase64UrlJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = encodeBase64UrlJson({ alg: 'HS256', typ: 'JWT' });
  const body = encodeBase64UrlJson(payload);
  return `${header}.${body}.fakesig`;
}

class MockCookieStore {
  values = new Map<string, string>();
  writes: Array<{ name: string; value: string; options?: Record<string, unknown> }> = [];
  deletes: string[] = [];

  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }

  set(name: string, value: string, options?: Record<string, unknown>): void {
    this.values.set(name, value);
    this.writes.push({ name, value, options });
  }

  delete(name: string): void {
    this.values.delete(name);
    this.deletes.push(name);
  }
}

describe('CookieTokenManager', () => {
  it('returns an unexpired access token without refreshing', () => {
    const cookies = new MockCookieStore();
    const accessToken = makeJwt({
      sub: 'u-1',
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    cookies.values.set('eb_access_token', accessToken);

    const manager = new CookieTokenManager(cookies);

    expect(manager.getAccessToken()).toBe(accessToken);
  });

  it('refreshes when the access token cookie is expired', async () => {
    const cookies = new MockCookieStore();
    cookies.values.set('eb_access_token', makeJwt({
      sub: 'u-expired',
      exp: Math.floor(Date.now() / 1000) - 10,
    }));
    const refreshToken = makeJwt({
      sub: 'u-expired',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    cookies.values.set('eb_refresh_token', refreshToken);

    const manager = new CookieTokenManager(cookies);
    const refreshedAccessToken = makeJwt({
      sub: 'u-expired',
      exp: Math.floor(Date.now() / 1000) + 900,
    });

    const result = await manager.getAccessToken(async (incomingRefreshToken) => {
      expect(incomingRefreshToken).toBe(refreshToken);
      return {
        accessToken: refreshedAccessToken,
        refreshToken,
      };
    });

    expect(result).toBe(refreshedAccessToken);
    expect(cookies.deletes).toContain('eb_access_token');
  });

  it('shares one in-flight refresh per client and retries after a failed refresh', async () => {
    const cookies = new MockCookieStore();
    const manager = new CookieTokenManager(cookies);
    cookies.values.set('eb_refresh_token', 'old-refresh');
    const error = new Error('refresh unavailable');
    const refresh = vi.fn(async () => { throw error; });

    const results = await Promise.allSettled([manager.getAccessToken(refresh), manager.getAccessToken(refresh)]);
    expect(results).toEqual(Array(2).fill({ status: 'rejected', reason: error }));
    expect(refresh).toHaveBeenCalledTimes(1);
    const retry = vi.fn(async () => ({ accessToken: 'fresh-access', refreshToken: 'fresh-refresh' }));
    expect(await Promise.all([manager.getAccessToken(retry), manager.getAccessToken(retry)]))
      .toEqual(['fresh-access', 'fresh-access']);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(cookies.writes).toHaveLength(2);
  });

  it('keeps simultaneous refreshes on distinct SSR clients independent', async () => {
    const makeClient = () => {
      const cookies = new MockCookieStore();
      cookies.values.set('eb_refresh_token', 'incoming-cookie');
      return { cookies, manager: new CookieTokenManager(cookies) };
    };
    const a = makeClient();
    const b = makeClient();
    const refresh = (id: string) => async () => ({ accessToken: id, refreshToken: `refresh-${id}` });
    expect(await Promise.all([a.manager.getAccessToken(refresh('a')), b.manager.getAccessToken(refresh('b'))]))
      .toEqual(['a', 'b']);
    expect(a.cookies.get('eb_refresh_token')).toBe('refresh-a');
    expect(b.cookies.get('eb_refresh_token')).toBe('refresh-b');
  });

  it.each(['clear', 'replace'] as const)('ignores an old refresh after a session %s', async (transition) => {
    const cookies = new MockCookieStore();
    cookies.values.set('eb_refresh_token', 'old-refresh');
    const manager = new CookieTokenManager(cookies);
    let complete!: (tokens: { accessToken: string; refreshToken: string }) => void;
    const pending = new Promise<{ accessToken: string; refreshToken: string }>((resolve) => { complete = resolve; });
    const access = manager.getAccessToken(() => pending);
    await Promise.resolve();

    if (transition === 'clear') manager.clearTokens();
    else manager.setTokens({ accessToken: 'new-access', refreshToken: 'new-refresh' });

    complete({ accessToken: 'old-session-access', refreshToken: 'old-session-rotated' });
    await expect(access).rejects.toMatchObject({ status: 401, slug: 'auth-state-changed' });
    expect(cookies.get('eb_access_token')).toBe(transition === 'clear' ? null : 'new-access');
    expect(cookies.get('eb_refresh_token')).toBe(transition === 'clear' ? null : 'new-refresh');
  });

  it('derives cookie maxAge from JWT expiry', () => {
    const cookies = new MockCookieStore();
    const accessToken = makeJwt({
      sub: 'u-ttl',
      exp: Math.floor(Date.now() / 1000) + 321,
    });
    const refreshToken = makeJwt({
      sub: 'u-ttl',
      exp: Math.floor(Date.now() / 1000) + 654,
    });

    const manager = new CookieTokenManager(cookies);
    manager.setTokens({ accessToken, refreshToken });

    const accessWrite = cookies.writes.find((entry) => entry.name === 'eb_access_token');
    const refreshWrite = cookies.writes.find((entry) => entry.name === 'eb_refresh_token');

    expect(accessWrite?.options?.maxAge).toBeTypeOf('number');
    expect(refreshWrite?.options?.maxAge).toBeTypeOf('number');
    expect(accessWrite!.options!.maxAge as number).toBeGreaterThan(0);
    expect(accessWrite!.options!.maxAge as number).toBeLessThanOrEqual(321);
    expect(refreshWrite!.options!.maxAge as number).toBeGreaterThan(0);
    expect(refreshWrite!.options!.maxAge as number).toBeLessThanOrEqual(654);
  });

  it('skips cookies.delete when getAccessToken is called without refreshFn and reflects intra-request overlay', async () => {
    const { ServerFlareBase } = await import('../ssr/src/server-client.js');
    const cookies = new MockCookieStore();
    cookies.values.set('eb_access_token', makeJwt({
      sub: 'u-ro',
      exp: Math.floor(Date.now() / 1000) - 60,
    }));

    const manager = new CookieTokenManager(cookies);
    expect(manager.getAccessToken()).toBeNull();
    expect(cookies.deletes).toHaveLength(0);

    // Simulate a read-only request CookieStore whose get() does not reflect writes
    const readOnlyStore = {
      get: (name: string) => (name === 'eb_access_token' ? 'initial-stale' : null),
      set: vi.fn(),
      delete: vi.fn(),
    };
    const roManager = new CookieTokenManager(readOnlyStore);
    const freshAccess = makeJwt({ sub: 'u-new', exp: Math.floor(Date.now() / 1000) + 600 });
    roManager.setTokens({ accessToken: freshAccess, refreshToken: 'r-new' });
    expect(roManager.getAccessToken()).toBe(freshAccess);
    expect(roManager.getRefreshToken()).toBe('r-new');

    roManager.invalidateAccessToken();
    expect(roManager.getAccessToken()).toBeNull();
    expect(roManager.getRefreshToken()).toBe('r-new');

    roManager.clearTokens();
    expect(roManager.getRefreshToken()).toBeNull();

    // decodeJwtPayload in ServerFlareBase returns null for tokens lacking non-empty string sub/id
    const invalidSubCookies = new MockCookieStore();
    invalidSubCookies.values.set('eb_access_token', makeJwt({
      sub: '',
      email: 'anon@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
    }));
    const ssr = new ServerFlareBase('http://localhost:8688', { cookies: invalidSubCookies });
    expect(ssr.getUser()).toBeNull();
  });

  it('passes path and domain options to cookies.delete', () => {
    const deleteCalls: Array<{ name: string; options?: Record<string, unknown> }> = [];
    const store = {
      get: () => null,
      set: vi.fn(),
      delete: (name: string, options?: Record<string, unknown>) => {
        deleteCalls.push({ name, options });
      },
    };
    const manager = new CookieTokenManager(store, {
      path: '/app',
      domain: '.example.com',
    });

    manager.clearTokens();

    expect(deleteCalls).toEqual([
      { name: 'eb_access_token', options: { path: '/app', domain: '.example.com' } },
      { name: 'eb_refresh_token', options: { path: '/app', domain: '.example.com' } },
    ]);
  });

  it('ignores invalidateAccessToken when failedToken does not match the current token (P1-22)', () => {
    const cookies = new MockCookieStore();
    const freshToken = makeJwt({ sub: 'u-fresh', exp: Math.floor(Date.now() / 1000) + 600 });
    cookies.values.set('eb_access_token', freshToken);
    cookies.values.set('eb_refresh_token', 'r-fresh');
    const manager = new CookieTokenManager(cookies);

    manager.invalidateAccessToken('stale-token');
    expect(manager.getAccessToken()).toBe(freshToken);
    expect(cookies.deletes).toHaveLength(0);

    manager.invalidateAccessToken(freshToken);
    expect(manager.getAccessToken()).toBeNull();
    expect(cookies.deletes).toContain('eb_access_token');
  });
});
