import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlareBaseError, defineConfig } from '@flarebase/shared';
import {
  WECHAT_MINIPROGRAM_PROVIDER_ID,
  exchangeWeChatMiniProgramCode,
  resolveWeChatMiniProgramConfig,
} from '../lib/wechat-miniprogram.js';
import { setConfig } from '../lib/runtime-config.js';
import { buildFunctionContext } from '../lib/functions.js';
import type { Env } from '../types.js';

const {
  upsertExternalIdentityMock,
  createSessionAndTokensMock,
  getUserByIdMock,
  ensureAuthSchemaMock,
} = vi.hoisted(() => ({
  upsertExternalIdentityMock: vi.fn(),
  createSessionAndTokensMock: vi.fn(),
  getUserByIdMock: vi.fn(),
  ensureAuthSchemaMock: vi.fn(),
}));

vi.mock('../lib/auth-external-identity.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth-external-identity.js')>(
    '../lib/auth-external-identity.js',
  );
  return {
    ...actual,
    upsertExternalIdentity: upsertExternalIdentityMock,
  };
});

vi.mock('../lib/auth-session-issuer.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth-session-issuer.js')>(
    '../lib/auth-session-issuer.js',
  );
  return {
    ...actual,
    createSessionAndTokens: createSessionAndTokensMock,
  };
});

vi.mock('../lib/auth-db.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth-db.js')>('../lib/auth-db.js');
  return {
    ...actual,
    resolveAuthDb: () => ({
      ensureAuthSchema: ensureAuthSchemaMock,
      getUserById: getUserByIdMock,
    }),
  };
});

import { authRoute } from '../routes/auth.js';

describe('WeChat Mini Program authentication', () => {
  beforeEach(() => {
    setConfig({});
    upsertExternalIdentityMock.mockReset();
    createSessionAndTokensMock.mockReset();
    getUserByIdMock.mockReset();
    ensureAuthSchemaMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setConfig({});
  });

  it('resolves credentials only when enabled with non-empty appId and appSecret', () => {
    expect(resolveWeChatMiniProgramConfig({} as Env)).toBeNull();

    setConfig(defineConfig({
      auth: {
        miniPrograms: {
          wechat: { enabled: false, appId: 'wx123', appSecret: 'sec' },
        },
      },
    }));
    expect(resolveWeChatMiniProgramConfig({} as Env)).toBeNull();

    setConfig(defineConfig({
      auth: {
        miniPrograms: {
          wechat: { enabled: true, appId: 'wx123', appSecret: '   ' },
        },
      },
    }));
    expect(resolveWeChatMiniProgramConfig({} as Env)).toBeNull();

    setConfig(defineConfig({
      auth: {
        miniPrograms: {
          wechat: { enabled: true, appId: ' wx123 ', appSecret: ' sec-456 ' },
        },
      },
    }));
    expect(resolveWeChatMiniProgramConfig({} as Env)).toEqual({
      enabled: true,
      appId: 'wx123',
      appSecret: 'sec-456',
    });
  });

  it('exchanges js_code via jscode2session and handles upstream/errcode failures', async () => {
    const okFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      expect(url.origin).toBe('https://api.weixin.qq.com');
      expect(url.pathname).toBe('/sns/jscode2session');
      expect(url.searchParams.get('appid')).toBe('wx-app');
      expect(url.searchParams.get('secret')).toBe('wx-sec');
      expect(url.searchParams.get('js_code')).toBe('code-123');
      expect(url.searchParams.get('grant_type')).toBe('authorization_code');
      return Response.json({ openid: 'o-123', unionid: 'u-456', session_key: 'sk-secret' });
    });

    await expect(
      exchangeWeChatMiniProgramCode('code-123', { appId: 'wx-app', appSecret: 'wx-sec' }, okFetch as unknown as typeof fetch),
    ).resolves.toEqual({ openid: 'o-123', unionid: 'u-456' });

    const rejectedFetch = vi.fn(async () =>
      Response.json({ errcode: 40029, errmsg: 'invalid code' }),
    );
    await expect(
      exchangeWeChatMiniProgramCode('bad', { appId: 'wx-app', appSecret: 'wx-sec' }, rejectedFetch as unknown as typeof fetch),
    ).rejects.toMatchObject({
      code: 401,
      slug: 'invalid-oauth-code',
    });

    await expect(
      exchangeWeChatMiniProgramCode('', { appId: 'wx-app', appSecret: 'wx-sec' }),
    ).rejects.toBeInstanceOf(FlareBaseError);
  });

  it('handles POST /wechat-miniprogram sign-up, returning sign-in, and disabled configuration', async () => {
    // 1. Disabled -> 404
    const disabledRes = await authRoute.fetch(
      new Request('https://api.example.test/wechat-miniprogram', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'wx-code-1' }),
      }),
      { DB: {} } as never,
    );
    expect(disabledRes.status).toBe(404);

    // 2. Enabled -> signup (created=true) then signin (created=false)
    setConfig(defineConfig({
      auth: {
        miniPrograms: {
          wechat: { enabled: true, appId: 'wx123', appSecret: 'wxsec' },
        },
      },
    }));

    const fetchStub = vi.fn(async () =>
      Response.json({ openid: 'wx-open-1', unionid: 'wx-union-1' }),
    );
    vi.stubGlobal('fetch', fetchStub);

    const mockUser = {
      id: 'user-wx-1',
      email: null,
      role: 'user',
      disabled: 0,
      verified: 1,
      isAnonymous: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    upsertExternalIdentityMock.mockResolvedValueOnce({ user: mockUser, created: true });
    getUserByIdMock.mockResolvedValueOnce(mockUser);
    createSessionAndTokensMock.mockResolvedValueOnce({
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      sessionId: 'sess-1',
    });

    const signupRes = await authRoute.fetch(
      new Request('https://api.example.test/wechat-miniprogram', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'wx-code-1' }),
      }),
      { DB: {} } as never,
    );
    expect(signupRes.status).toBe(200);
    await expect(signupRes.json()).resolves.toMatchObject({
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      created: true,
      user: { id: 'user-wx-1' },
    });
    expect(WECHAT_MINIPROGRAM_PROVIDER_ID).toBe('wechat-mp');
    expect(upsertExternalIdentityMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        provider: WECHAT_MINIPROGRAM_PROVIDER_ID,
        providerUserId: 'wx-open-1',
        customClaims: { openid: 'wx-open-1', unionid: 'wx-union-1' },
      }),
      expect.anything(),
    );

    upsertExternalIdentityMock.mockResolvedValueOnce({ user: mockUser, created: false });
    getUserByIdMock.mockResolvedValueOnce(mockUser);
    createSessionAndTokensMock.mockResolvedValueOnce({
      accessToken: 'at-2',
      refreshToken: 'rt-2',
      sessionId: 'sess-2',
    });

    const signinRes = await authRoute.fetch(
      new Request('https://api.example.test/wechat-miniprogram', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'wx-code-2' }),
      }),
      { DB: {} } as never,
    );
    expect(signinRes.status).toBe(200);
    await expect(signinRes.json()).resolves.toMatchObject({
      accessToken: 'at-2',
      created: false,
    });
  });

  it('exposes admin.auth.exchangeWeChatMiniProgramCode in function context using runtime config', async () => {
    setConfig(defineConfig({
      auth: {
        miniPrograms: {
          wechat: { enabled: true, appId: 'wx-ctx-id', appSecret: 'wx-ctx-sec' },
        },
      },
    }));

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ openid: 'ctx-open-1' })));
    const ctx = buildFunctionContext({
      env: {} as Env,
      request: new Request('https://api.example.test/api/functions/login'),
      auth: null,
      config: {},
    });

    await expect(ctx.admin.auth.exchangeWeChatMiniProgramCode('ctx-code')).resolves.toEqual({
      openid: 'ctx-open-1',
    });

    setConfig({});
    await expect(ctx.admin.auth.exchangeWeChatMiniProgramCode('ctx-code')).rejects.toMatchObject({
      code: 400,
      slug: 'provider-not-configured',
    });
  });
});
