import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlareBaseError, type GeneratedDbApi, type HttpClient } from '@flarebase/core';
import { AuthClient } from '../../src/auth.js';
import { DatabaseLiveClient } from '../../src/database-live.js';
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

function makeStorage(seed: Record<string, string> = {}): { map: Map<string, string>; storage: AsyncStorageAdapter } {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    map,
    storage: {
      getItem: async (k) => map.get(k) ?? null,
      setItem: async (k, v) => { map.set(k, v); },
      removeItem: async (k) => { map.delete(k); },
    },
  };
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(raw: string) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(parsed);
    if (parsed.type === 'auth') {
      queueMicrotask(() => this.emitMessage({ type: 'auth_success', userId: 'u-rn', connectionId: 'c-1' }));
    }
  }

  close() {
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  emitMessage(data: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  emitClose(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe('Audit Batch 3b React Native SDK regressions', () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('emits onAuthStateChange on restore() and awaits tokenManager.ready() in DatabaseLiveClient.connect() (P1-24)', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      accessToken: makeJwt('u-restored'),
      refreshToken: makeJwt('u-restored'),
    })));
    const { storage } = makeStorage();
    const initial = new TokenManager('http://localhost:8688', storage);
    await initial.ready();
    await initial.setTokens({ accessToken: makeJwt('u-restored'), refreshToken: makeJwt('u-restored') });
    initial.destroy();

    let releaseReady!: () => void;
    const readyGate = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    const restored = new TokenManager('http://localhost:8688', {
      getItem: async (k) => {
        await readyGate;
        return storage.getItem(k);
      },
      setItem: storage.setItem,
      removeItem: storage.removeItem,
    });

    const events: Array<string | null> = [];
    restored.onAuthStateChange((user) => events.push(user?.id ?? null));
    const live = new DatabaseLiveClient('http://localhost:8688', restored);
    const connectPromise = live.connect('dblive:posts');
    expect(FakeWebSocket.instances).toHaveLength(0);

    releaseReady();
    await restored.ready();
    await vi.waitFor(() => expect(events).toContain('u-restored'));
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await connectPromise;

    live.disconnect();
    restored.destroy();
  });

  it('ignores mismatched failedToken in TokenManager.invalidateAccessToken (P1-22)', async () => {
    const { storage } = makeStorage();
    const tm = new TokenManager('http://localhost:8688', storage);
    await tm.ready();
    const fresh = makeJwt('u-fresh');
    await tm.setTokens({ accessToken: fresh, refreshToken: 'r-fresh' });

    tm.invalidateAccessToken('stale-token');
    await expect(tm.getAccessToken()).resolves.toBe(fresh);

    tm.invalidateAccessToken(fresh);
    const doRefresh = vi.fn(async () => ({ accessToken: makeJwt('u-refreshed'), refreshToken: 'r-2' }));
    await expect(tm.getAccessToken(doRefresh)).resolves.toContain('eyJ');
    expect(doRefresh).toHaveBeenCalledTimes(1);
    tm.destroy();
  });

  it('settles connectingPromise on disconnect/suspend/leave, handles 4006 without session, and matches colon docIds (P1-23)', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const { storage } = makeStorage();
    const tm = new TokenManager('http://localhost:8688', storage);
    await tm.ready();
    await tm.setTokens({ accessToken: makeJwt('u-rn-live'), refreshToken: 'r-rn-live' });

    const live = new DatabaseLiveClient('http://localhost:8688', tm);
    const c1 = live.connect('dblive:posts');
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    live.suspend();
    await expect(c1).rejects.toMatchObject({ code: 499 });

    const c2 = live.connect('dblive:posts');
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    live.disconnect();
    await expect(c2).rejects.toMatchObject({ code: 499 });

    // 4006 without refresh token sets waitingForAuth = true
    await tm.setTokens({ accessToken: makeJwt('u-rn-once'), refreshToken: '' });
    const live3 = new DatabaseLiveClient('http://localhost:8688', tm);
    const c3 = live3.connect('dblive:items');
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.open();
    await c3;
    ws3.emitClose(4006, 'Expired');
    expect((live3 as any).waitingForAuth).toBe(true);

    // Colon-safe docId matching
    const seen: Array<{ docId: string }> = [];
    live3.onSnapshot('dblive:notes:a:b', (change) => seen.push(change));
    (live3 as any).handleMessage(JSON.stringify({
      type: 'db_change',
      channel: 'dblive:notes:a:b',
      changeType: 'added',
      docId: 'a:b',
      data: { id: 'a:b' },
    }));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.docId).toBe('a:b');
    live3.disconnect();

    // RoomClient leave settles connectingPromise and 4006 without session enters waitingForAuth
    await tm.setTokens({ accessToken: makeJwt('u-rn-room'), refreshToken: 'r-rn-room' });
    const room = new RoomClient('http://localhost:8688', 'room-1', tm);
    const j1 = room.join();
    room.leave();
    await expect(j1).rejects.toMatchObject({ code: 499 });

    await tm.setTokens({ accessToken: makeJwt('u-rn-room-2'), refreshToken: '' });
    const room2 = new RoomClient('http://localhost:8688', 'room-2', tm);
    const j2 = room2.join();
    const roomWs = FakeWebSocket.instances.at(-1)!;
    roomWs.open();
    await j2;
    roomWs.emitClose(4006, 'Expired');
    expect((room2 as any).waitingForAuth).toBe(true);
    room2.leave();

    tm.destroy();
  });

  it('deduplicates refreshSession, rejects non-HTTP(S) linkWithOAuth, and rethrows non-401 handleOAuthCallback errors (P1-26)', async () => {
    const { storage } = makeStorage();
    const tm = new TokenManager('http://localhost:8688', storage);
    await tm.ready();
    await tm.setTokens({ accessToken: makeJwt('u-rn'), refreshToken: 'r-1' });

    const authRefresh = vi.fn(async () => ({
      accessToken: makeJwt('u-rn-2'),
      refreshToken: 'r-2',
    }));
    const core = {
      oauthLinkStart: vi.fn().mockResolvedValue({ redirectUrl: 'javascript:alert(1)' }),
    } as unknown as GeneratedDbApi;
    const corePublic = {
      authRefresh,
    } as unknown as GeneratedDbApi;
    const http = {
      getBaseUrl: () => 'http://localhost:8688',
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok' }),
      postPublic: vi.fn()
        .mockRejectedValueOnce(new FlareBaseError(500, 'Server boom'))
        .mockRejectedValueOnce(new FlareBaseError(401, 'Auth response returned an invalid access token.')),
    } as unknown as HttpClient;
    const auth = new AuthClient(http, tm, core, corePublic);

    // Concurrent refreshSession deduplicates to one call
    const [r1, r2] = await Promise.all([auth.refreshSession(), auth.refreshSession()]);
    expect(authRefresh).toHaveBeenCalledTimes(1);
    expect(r1.refreshToken).toBe('r-2');
    expect(r2.refreshToken).toBe('r-2');

    // linkWithOAuth rejects javascript: redirectUrl even without linking configured
    await expect(auth.linkWithOAuth('google', { redirectUrl: 'https://app.example.com/cb' }))
      .rejects.toThrow(/HTTP\(S\)/i);

    // handleOAuthCallback rethrows unexpected 500 error
    const start1 = await auth.signInWithOAuth('google', { redirectUrl: 'https://app.example.com/cb' });
    const nonce1 = new URL(start1.url).searchParams.get('oauth_recovery_nonce')!;
    const ticket1 = 'b'.repeat(64);
    await expect(
      auth.handleOAuthCallback(`https://app.example.com/cb?oauth_exchange_ticket=${ticket1}&oauth_recovery_nonce=${nonce1}`),
    ).rejects.toMatchObject({ code: 500, message: 'Server boom' });

    // Invalid-access-token 401 still returns null
    const start2 = await auth.signInWithOAuth('google', { redirectUrl: 'https://app.example.com/cb' });
    const nonce2 = new URL(start2.url).searchParams.get('oauth_recovery_nonce')!;
    const ticket2 = 'c'.repeat(64);
    await expect(
      auth.handleOAuthCallback(`https://app.example.com/cb?oauth_exchange_ticket=${ticket2}&oauth_recovery_nonce=${nonce2}`),
    ).resolves.toBeNull();

    tm.destroy();
  });
});
