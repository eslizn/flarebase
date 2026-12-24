import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlareBaseError, HttpClient } from '@flarebase/core';
import { AuthClient } from '../../src/auth.js';
import { createClient } from '../../src/client.js';
import { DatabaseLiveClient } from '../../src/database-live.js';
import { RoomClient } from '../../src/room.js';
import { TokenManager } from '../../src/token-manager.js';
import {
  fetchSiteKey,
  getCaptchaToken,
  invalidateSiteKeyCache,
} from '../../src/turnstile.js';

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

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  static reset() { MockBroadcastChannel.channels.clear(); }

  onmessage: ((event: MessageEvent) => void) | null = null;
  private listeners = new Set<(event: MessageEvent) => void>();

  constructor(public readonly name: string) {
    let set = MockBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      MockBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown) {
    const event = { data } as MessageEvent;
    for (const peer of MockBroadcastChannel.channels.get(this.name) ?? []) {
      if (peer === this) continue;
      peer.onmessage?.(event);
      for (const listener of peer.listeners) listener(event);
    }
  }

  addEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listeners.delete(listener);
  }

  close() {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

function createStorageMock() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
      key: (index: number) => Array.from(map.keys())[index] ?? null,
      get length() { return map.size; },
    },
  };
}

function installBrowserEnv() {
  const { map, storage } = createStorageMock();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    location: { href: 'http://localhost:4173/app', origin: 'http://localhost:4173' },
    history: { state: null, replaceState: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
  return { map, storage };
}

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(raw: string) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(parsed);
    if (parsed.type === 'auth') {
      queueMicrotask(() => this.emitMessage({ type: 'auth_success', userId: 'u-auth', connectionId: 'c-1' }));
    }
  }

  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith = { code, reason };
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

describe('Audit Batch 3b Web SDK regressions', () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    MockBroadcastChannel.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ignores mismatched failedToken in TokenManager.invalidateAccessToken (P1-22)', async () => {
    installBrowserEnv();
    const tm = new TokenManager('http://localhost:8688');
    const fresh = makeJwt('u-fresh');
    tm.setTokens({ accessToken: fresh, refreshToken: 'r-fresh' });

    tm.invalidateAccessToken('stale-token');
    await expect(tm.getAccessToken()).resolves.toBe(fresh);

    tm.invalidateAccessToken(fresh);
    const doRefresh = vi.fn(async () => ({ accessToken: makeJwt('u-refreshed'), refreshToken: 'r-2' }));
    await expect(tm.getAccessToken(doRefresh)).resolves.toContain('eyJ');
    expect(doRefresh).toHaveBeenCalledTimes(1);
    tm.destroy();
  });

  it('broadcasts authEpoch and rejects stale, malformed, or pending-signout token-refreshed messages (P1-25)', async () => {
    installBrowserEnv();
    const sender = new TokenManager('http://localhost:8688');
    const receiver = new TokenManager('http://localhost:8688');
    const initialAccess = makeJwt('u-1');
    const freshAccess = makeJwt('u-2');
    receiver.setTokens({ accessToken: initialAccess, refreshToken: 'r-1' });
    // Advance receiver epoch so messages with lower authEpoch are stale
    receiver.clearTokens();
    receiver.setTokens({ accessToken: initialAccess, refreshToken: 'r-1' });
    const currentEpoch = receiver.captureAuthEpoch();
    expect(currentEpoch).toBeGreaterThan(0);

    const peer = new MockBroadcastChannel((sender as any).keys.broadcastChannelName);
    const seen: Array<{ type: string; authEpoch?: unknown }> = [];
    const spyChannel = new MockBroadcastChannel((sender as any).keys.broadcastChannelName);
    spyChannel.onmessage = (event) => {
      seen.push(event.data as { type: string; authEpoch?: unknown });
    };

    // Outgoing broadcast carries authEpoch and valid peer update is accepted
    (sender as any).broadcastTokenRefreshed({ accessToken: freshAccess, refreshToken: 'r-2' });
    expect(seen.at(-1)).toMatchObject({ type: 'token-refreshed', authEpoch: sender.captureAuthEpoch() });
    await expect(receiver.getAccessToken()).resolves.toBe(freshAccess);

    // Stale authEpoch is rejected
    peer.postMessage({
      type: 'token-refreshed',
      accessToken: makeJwt('u-stale'),
      refreshToken: 'r-stale',
      authEpoch: currentEpoch - 1,
    });
    await expect(receiver.getAccessToken()).resolves.toBe(freshAccess);

    // Non-string / empty tokens are rejected
    peer.postMessage({ type: 'token-refreshed', accessToken: '', refreshToken: 'r-bad', authEpoch: currentEpoch });
    peer.postMessage({ type: 'token-refreshed', accessToken: 123, refreshToken: 'r-bad', authEpoch: currentEpoch });
    await expect(receiver.getAccessToken()).resolves.toBe(freshAccess);

    // Legacy message omitting authEpoch is rejected once local refresh session is cleared
    receiver.clearTokens();
    peer.postMessage({
      type: 'token-refreshed',
      accessToken: makeJwt('u-after-signout'),
      refreshToken: 'r-after',
    });
    await expect(receiver.getAccessToken()).resolves.toBeNull();

    peer.close();
    spyChannel.close();
    sender.destroy();
    receiver.destroy();
  });

  it('settles connectingPromise on disconnect/leave, handles 4006 without session, recovers auth, and matches colon docIds (P1-23)', async () => {
    installBrowserEnv();
    vi.stubGlobal('WebSocket', FakeWebSocket);

    const tm = new TokenManager('http://localhost:8688');
    tm.setTokens({ accessToken: makeJwt('u-live'), refreshToken: 'r-live' });

    // DatabaseLiveClient: disconnect settles in-flight connectingPromise
    const live = new DatabaseLiveClient('http://localhost:8688', tm);
    const liveConnect = live.connect('dblive:posts');
    expect(FakeWebSocket.instances).toHaveLength(1);
    live.disconnect();
    await expect(liveConnect).rejects.toMatchObject({ code: 499 });

    // DatabaseLiveClient: 4006 with no auth context sets waitingForAuth = true
    const invalidateSpy = vi.spyOn(tm, 'invalidateAccessToken');
    const live3 = new DatabaseLiveClient('http://localhost:8688', tm);
    tm.setTokens({ accessToken: makeJwt('u-live-3'), refreshToken: '' });
    const liveConnect3 = live3.connect('dblive:items');
    const ws3 = FakeWebSocket.instances.at(-1)!;
    ws3.open();
    await liveConnect3;
    ws3.emitClose(4006, 'Token expired');
    expect(invalidateSpy).toHaveBeenCalled();
    expect((live3 as any).waitingForAuth).toBe(true);

    // DatabaseLiveClient: recoverAuthentication invalidates stale token before re-auth
    const oldToken = makeJwt('u-rec');
    tm.setTokens({ accessToken: oldToken, refreshToken: 'r-rec' });
    const liveRec = new DatabaseLiveClient('http://localhost:8688', tm);
    const recConnect = liveRec.connect('dblive:notes');
    const wsRec = FakeWebSocket.instances.at(-1)!;
    wsRec.open();
    await recConnect;
    invalidateSpy.mockClear();
    vi.spyOn(tm, 'getAccessToken').mockResolvedValue(makeJwt('u-rec-fresh'));
    wsRec.emitMessage({ type: 'error', code: 'NOT_AUTHENTICATED', message: 'Expired' });
    await vi.waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith(oldToken));

    // Colon-safe docId matching on DatabaseLiveClient
    const seenChanges: Array<{ docId: string }> = [];
    liveRec.onSnapshot('dblive:notes:a:b', (change) => seenChanges.push(change));
    (liveRec as any).handleMessage(JSON.stringify({
      type: 'db_change',
      channel: 'dblive:notes:a:b',
      changeType: 'added',
      docId: 'a:b',
      data: { id: 'a:b' },
    }));
    expect(seenChanges).toHaveLength(1);
    expect(seenChanges[0]!.docId).toBe('a:b');

    live3.disconnect();
    liveRec.disconnect();

    // RoomClient: leave settles in-flight connectingPromise & 4006 with no auth context sets waitingForAuth
    vi.restoreAllMocks();
    tm.setTokens({ accessToken: makeJwt('u-room'), refreshToken: 'r-room' });
    const room = new RoomClient('http://localhost:8688', 'room-1', tm);
    const roomJoin = room.join();
    room.leave();
    await expect(roomJoin).rejects.toMatchObject({ code: 499 });

    tm.setTokens({ accessToken: makeJwt('u-room-2'), refreshToken: '' });
    const room2 = new RoomClient('http://localhost:8688', 'room-2', tm);
    const roomJoin2 = room2.join();
    const roomWs = FakeWebSocket.instances.at(-1)!;
    roomWs.open();
    await roomJoin2;
    roomWs.emitClose(4006, 'Token expired');
    expect((room2 as any).waitingForAuth).toBe(true);
    room2.leave();

    tm.destroy();
  });

  it('rethrows unexpected ticket-exchange FlareBaseError and rejects javascript: in linkWithOAuth (P1-26)', async () => {
    const { storage } = installBrowserEnv();
    vi.stubGlobal('document', { title: 'OAuth Callback' });
    window.history.replaceState = vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
      if (url !== undefined && url !== null) {
        window.location.href = new URL(String(url), window.location.origin).toString();
      }
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).includes('/api/config')) {
        return Response.json({ captcha: null });
      }
      return Response.json({ message: 'Exchange backend error' }, { status: 500 });
    }));
    const tm = new TokenManager('http://localhost:8688');
    const core = {
      oauthLinkStart: vi.fn().mockResolvedValue({ redirectUrl: 'javascript:alert(1)' }),
    };
    const corePublic = {};
    const http = new HttpClient({ baseUrl: 'http://localhost:8688', tokenManager: tm });
    const auth = new AuthClient(http, tm, core as never, corePublic as never);

    await expect(auth.linkWithOAuth('google', { redirectUrl: 'http://localhost:4173/cb' }))
      .rejects.toThrow(/HTTP\(S\)/i);

    const start = await auth.signInWithOAuth('google', { navigate: false });
    const nonce = new URL(start.url).searchParams.get('oauth_recovery_nonce')!;
    const ticket = 'a'.repeat(64);
    window.location.href = `http://localhost:4173/app?oauth_exchange_ticket=${ticket}&oauth_recovery_nonce=${nonce}`;

    await expect(auth.handleOAuthCallback()).rejects.toMatchObject({
      code: 500,
      message: 'Exchange backend error',
    });
    expect(storage.length).toBeGreaterThanOrEqual(0);
    tm.destroy();
  });

  it('returns working unsubscribe callbacks from push listeners and preserves signOut options', async () => {
    installBrowserEnv();
    let swListener: ((event: MessageEvent) => void) | null = null;
    vi.stubGlobal('navigator', {
      onLine: true,
      userAgent: 'Vitest',
      language: 'en-US',
      serviceWorker: {
        addEventListener: vi.fn((type: string, cb: (event: MessageEvent) => void) => {
          if (type === 'message') swListener = cb;
        }),
        removeEventListener: vi.fn(),
      },
    });
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient('http://localhost:8688');
    const onMsg = vi.fn();
    const onOpen = vi.fn();
    const unsubMsg = client.push.onMessage(onMsg);
    const unsubOpen = client.push.onMessageOpenedApp(onOpen);

    swListener!({ data: { type: 'push', payload: { title: 'first' } } } as MessageEvent);
    swListener!({ data: { type: 'notificationclick', payload: { title: 'open-1' } } } as MessageEvent);
    expect(onMsg).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);

    unsubMsg();
    unsubOpen();
    swListener!({ data: { type: 'push', payload: { title: 'second' } } } as MessageEvent);
    swListener!({ data: { type: 'notificationclick', payload: { title: 'open-2' } } } as MessageEvent);
    expect(onMsg).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);

    (client as any).tokenManager.setTokens({ accessToken: makeJwt('u-so'), refreshToken: 'r-so' });
    await client.auth.signOut({ pushDeviceId: 'custom-device-1' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const signOutCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/auth/signout'));
    expect(signOutCall).toBeTruthy();
    expect(JSON.parse(String((signOutCall![1] as RequestInit).body))).toMatchObject({
      pushDeviceId: 'custom-device-1',
    });
    client.destroy();
  });

  it('preserves host Turnstile script, sets ARIA dialog attributes, guards siteKey cache invalidation, and honors subpath baseUrl', async () => {
    const baseUrl = `https://turnstile-batch3b-${crypto.randomUUID()}.example/subpath/`;
    let resolveFirstFetch!: (res: Response) => void;
    const fetchUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      fetchUrls.push(String(input));
      if (fetchUrls.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return Promise.resolve(Response.json({ captcha: { siteKey: 'fresh-key' } }));
    }));

    const firstFetch = fetchSiteKey(baseUrl);
    invalidateSiteKeyCache(baseUrl);
    resolveFirstFetch(Response.json({ captcha: { siteKey: 'stale-key' } }));
    expect(await firstFetch).toBe('stale-key');
    expect(await fetchSiteKey(baseUrl)).toBe('fresh-key');
    expect(fetchUrls).toEqual([
      `${baseUrl.replace(/\/+$/, '')}/api/config`,
      `${baseUrl.replace(/\/+$/, '')}/api/config`,
    ]);

    // Full DOM mock: host-owned <script> keeps listeners and is NOT removed on failure
    const scriptListeners = new Map<string, Set<EventListener>>();
    const hostScript = {
      src: 'https://challenges.cloudflare.com/turnstile/v0/api.js',
      dataset: {} as Record<string, string>,
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        let set = scriptListeners.get(type);
        if (!set) { set = new Set(); scriptListeners.set(type, set); }
        set.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        scriptListeners.get(type)?.delete(fn);
      }),
      getAttribute: vi.fn(() => null),
      remove: vi.fn(),
    };
    const hostListener = vi.fn();
    hostScript.addEventListener('error', hostListener);

    const createdDivs: Array<{ attributes: Record<string, string> }> = [];
    vi.stubGlobal('document', {
      querySelector: vi.fn(() => hostScript),
      createElement: vi.fn(() => {
        const attributes: Record<string, string> = {};
        const el = {
          attributes,
          style: { cssText: '', display: '' },
          setAttribute: vi.fn((k: string, v: string) => { attributes[k] = v; }),
          appendChild: vi.fn(),
          remove: vi.fn(),
        };
        createdDivs.push(el);
        return el;
      }),
      head: { appendChild: vi.fn() },
      body: { appendChild: vi.fn() },
    });
    vi.stubGlobal('window', {});

    const pending = getCaptchaToken('site-key', 'signin');
    for (const listener of scriptListeners.get('error') ?? []) {
      listener(new Event('error'));
    }
    await expect(pending).rejects.toMatchObject({ reason: 'script_load_error' });
    expect(hostListener).toHaveBeenCalledTimes(1);
    expect(hostScript.remove).not.toHaveBeenCalled();

    // Ready Turnstile creates dialog overlay with ARIA attributes
    vi.stubGlobal('window', {
      turnstile: {
        render: vi.fn((_container, options) => {
          queueMicrotask(() => options.callback?.('tok-aria'));
          return 'w1';
        }),
        remove: vi.fn(),
        reset: vi.fn(),
      },
    });
    await expect(getCaptchaToken('site-key', 'signin')).resolves.toBe('tok-aria');
    expect(createdDivs[0]!.attributes).toMatchObject({
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Security verification',
    });
  });
});
