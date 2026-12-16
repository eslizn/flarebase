import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlareBaseError, type HttpClient, type GeneratedDbApi } from '@flarebase/core';
import { AuthClient } from '../../src/auth.js';
import { DatabaseLiveClient } from '../../src/database-live.js';
import { LifecycleManager } from '../../src/lifecycle.js';
import { RoomClient } from '../../src/room.js';
import { TokenManager, type AsyncStorageAdapter } from '../../src/token-manager.js';

function b64Url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function makeJwt(sub: string, extra: Record<string, unknown> = {}): string {
  return `${b64Url({ alg: 'HS256', typ: 'JWT' })}.${b64Url({
    sub,
    exp: Math.floor(Date.now() / 1000) + 600,
    ...extra,
  })}.sig`;
}

function makeStorage(): AsyncStorageAdapter {
  const map = new Map<string, string>();
  return {
    getItem: async (k) => map.get(k) ?? null,
    setItem: async (k, v) => { map.set(k, v); },
    removeItem: async (k) => { map.delete(k); },
  };
}

describe('Wave 5 React Native SDK regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('deduplicates concurrent getAccessToken refreshes before await', async () => {
    const tm = new TokenManager('http://localhost:8688', makeStorage());
    await tm.ready();
    await tm.setTokens({
      accessToken: makeJwt('rn-dedup', { exp: Math.floor(Date.now() / 1000) - 10 }),
      refreshToken: makeJwt('rn-dedup'),
    });
    (tm as any).accessToken = null;

    const doRefresh = vi.fn(async () => ({
      accessToken: makeJwt('rn-dedup'),
      refreshToken: makeJwt('rn-dedup', { jti: 'r2' }),
    }));

    const [t1, t2] = await Promise.all([
      tm.getAccessToken(doRefresh),
      tm.getAccessToken(doRefresh),
    ]);
    expect(doRefresh).toHaveBeenCalledTimes(1);
    expect(t1).toBe(t2);
    tm.destroy();
  });

  it('throws FlareBaseError(401) from refreshSession and adopts single-token updateProfile without clobbering claims', async () => {
    const tm = new TokenManager('http://localhost:8688', makeStorage());
    await tm.ready();
    const core = {
      authUpdateProfile: vi.fn(),
    } as unknown as GeneratedDbApi;
    const corePublic = {
      authRefresh: vi.fn().mockRejectedValue(new FlareBaseError(401, 'Invalid refresh token')),
      authVerifyPhone: vi.fn().mockResolvedValue({ mfaRequired: true, mfaTicket: 't-rn', factors: [] }),
    } as unknown as GeneratedDbApi;
    const http = {
      getBaseUrl: () => 'http://localhost:8688',
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok' }),
    } as unknown as HttpClient;
    const auth = new AuthClient(http, tm, core, corePublic);

    await expect(auth.refreshSession()).rejects.toMatchObject({ code: 401 });

    await tm.setTokens({
      accessToken: makeJwt('u-rn', { email: 'rn@example.com', role: 'member' }),
      refreshToken: makeJwt('u-rn'),
    });
    vi.mocked(core.authUpdateProfile).mockResolvedValue({
      accessToken: makeJwt('u-rn', { email: 'rn@example.com', role: 'member' }),
      user: { id: 'u-rn', displayName: 'RN Updated' },
    } as never);

    const updated = await auth.updateProfile({ displayName: 'RN Updated' });
    expect(updated).toMatchObject({
      id: 'u-rn',
      email: 'rn@example.com',
      role: 'member',
      displayName: 'RN Updated',
    });

    const mfaRes = await auth.verifyPhone({ phone: '+15551112222', code: '000000' });
    expect(mfaRes).toMatchObject({ mfaRequired: true, mfaTicket: 't-rn' });

    await expect(auth.refreshSession()).rejects.toMatchObject({ code: 401 });
    expect(tm.getRefreshToken()).toBeNull();
    tm.destroy();
  });

  it('preserves DatabaseLiveClient subscriptions across background suspend() and resets RoomClient reconnectAttempts on sync', async () => {
    const tm = new TokenManager('http://localhost:8688', makeStorage());
    await tm.ready();
    await tm.setTokens({
      accessToken: makeJwt('u-ws'),
      refreshToken: makeJwt('u-ws'),
    });

    const live = new DatabaseLiveClient('http://localhost:8688', tm);
    (live as any).connectedChannels.add('dblive:notes');
    (live as any).subscriptions.set('dblive:notes', [{ channel: 'dblive:notes', handler: vi.fn() }]);
    const wsClose = vi.fn();
    (live as any).ws = { close: wsClose };
    (live as any).connected = true;

    let changeHandler: ((state: string) => void) | null = null;
    const reconnectSpy = vi.spyOn(live, 'reconnect').mockImplementation(() => {});
    const lifecycle = new LifecycleManager(
      tm,
      live,
      {
        currentState: 'active',
        addEventListener: (_t, h) => {
          changeHandler = h;
          return { remove: vi.fn() };
        },
      },
    );
    lifecycle.start();
    changeHandler?.('background');
    expect(wsClose).toHaveBeenCalled();
    expect((live as any).connectedChannels.has('dblive:notes')).toBe(true);
    expect((live as any).subscriptions.has('dblive:notes')).toBe(true);

    changeHandler?.('active');
    expect(reconnectSpy).toHaveBeenCalledOnce();
    lifecycle.stop();

    const room = new RoomClient('http://localhost:8688', 'room-rn', tm);
    (room as any).reconnectAttempts = 4;
    (room as any).handleSync({
      sharedState: {},
      sharedVersion: 1,
      playerState: {},
      playerVersion: 1,
    });
    expect((room as any).reconnectAttempts).toBe(0);
    room.members.onSnapshot(() => {});
    room.session.onRecoveryFailure(() => {});
    room.destroy();
    expect((room as any).memberSnapshotHandlers.length).toBe(0);
    expect((room as any).recoveryFailureHandlers.length).toBe(0);
    tm.destroy();
  });
});
