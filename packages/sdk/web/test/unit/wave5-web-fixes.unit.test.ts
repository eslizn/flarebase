import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DefaultDbApi, HttpClient, HttpClientAdapter } from '@flarebase/core';
import { AuthClient } from '../../src/auth.js';
import { ClientAnalytics } from '../../src/analytics.js';
import {
  changePassphraseSecretBox,
  createPassphraseSecretBox,
} from '../../src/crypto-box.js';
import { DatabaseLiveClient } from '../../src/database-live.js';
import { createRoomCollab } from '../../src/room-collab-core.js';
import { RoomClient } from '../../src/room.js';
import { TokenManager } from '../../src/token-manager.js';

function b64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function makeJwt(payload: Record<string, unknown>): string {
  return `${b64UrlJson({ alg: 'HS256', typ: 'JWT' })}.${b64UrlJson({
    exp: Math.floor(Date.now() / 1000) + 600,
    ...payload,
  })}.sig`;
}

describe('Wave 5 Web SDK regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rejects corrupt low or unbounded stored PBKDF2 iterations in crypto-box', async () => {
    const name = `corrupt-${Math.random().toString(36).slice(2)}`;
    const dbName = `${name}::keys`;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('keys')) {
          req.result.createObjectStore('keys');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('keys', 'readwrite');
        tx.objectStore('keys').put({
          algorithm: 'PBKDF2-SHA256+AES-GCM',
          iterations: 100,
          iv: new Uint8Array(12),
          salt: new Uint8Array(16),
          wrappedKey: new Uint8Array(48),
        }, 'wrapped');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      req.onerror = () => reject(req.error);
    });

    await expect(createPassphraseSecretBox(name, 'secret')).resolves.toEqual({ error: 'unavailable' });
    await expect(changePassphraseSecretBox(name, 'secret', 'next')).resolves.toEqual({ error: 'unavailable' });
    await expect(createPassphraseSecretBox(`${name}-max`, 'secret', { iterations: 5_000_001 })).rejects.toThrow(/exceeds the maximum/);
  });

  it('prevents cross-account user field leaks and handles MFA challenges on OTP/passkeys in AuthClient', async () => {
    const http = new HttpClient({ baseUrl: 'http://localhost:8688' });
    const tm = new TokenManager('http://localhost:8688');
    const core = new DefaultDbApi(new HttpClientAdapter(http));
    const corePublic = new DefaultDbApi(new HttpClientAdapter(http));
    const auth = new AuthClient(http, tm, core, corePublic);

    // Seed account A with custom metadata
    tm.setTokens({
      accessToken: makeJwt({ sub: 'user-a', email: 'a@example.com', displayName: 'Alice' }),
      refreshToken: 'refresh-a',
    });

    // Sign in as account B returning partial user object
    vi.spyOn(corePublic, 'authVerifyEmailOtp').mockResolvedValue({
      user: { id: 'user-b', customClaims: { plan: 'pro' } },
      accessToken: makeJwt({ sub: 'user-b' }),
      refreshToken: 'refresh-b',
    } as never);

    await auth.verifyEmailOtp({ email: 'b@example.com', code: '123456' });
    expect(tm.getCurrentUser()?.id).toBe('user-b');
    expect(tm.getCurrentUser()?.email).toBeUndefined();
    expect(tm.getCurrentUser()?.customClaims).toEqual({ plan: 'pro' });

    // MFA challenge returned from verifyPhone / passkeysAuthenticate must not adopt tokens
    vi.spyOn(corePublic, 'authVerifyPhone').mockResolvedValue({
      mfaRequired: true,
      mfaTicket: 'mfa-phone-1',
      factors: [{ id: 'f1', type: 'totp' }],
    } as never);
    const phoneRes = await auth.verifyPhone({ phone: '+15550000', code: '000000' });
    expect(phoneRes).toMatchObject({ mfaRequired: true, mfaTicket: 'mfa-phone-1' });
    expect(tm.getCurrentUser()?.id).toBe('user-b');

    vi.spyOn(corePublic, 'authPasskeysAuthenticate').mockResolvedValue({
      mfaRequired: true,
      mfaTicket: 'mfa-pk-1',
      factors: [{ id: 'f2', type: 'totp' }],
    } as never);
    const pkRes = await auth.passkeysAuthenticate({});
    expect(pkRes).toMatchObject({ mfaRequired: true, mfaTicket: 'mfa-pk-1' });
    tm.destroy();
  });

  it('strips undefined userOverride keys and notifies fallbackRefreshWaiters in TokenManager', async () => {
    const tm = new TokenManager('http://localhost:8688');
    const accessToken = makeJwt({ sub: 'u-merge', email: 'u@example.com', role: 'user' });
    tm.setTokens({ accessToken, refreshToken: 'r-merge' }, {
      id: 'u-merge',
      email: undefined,
      displayName: 'Merged Name',
    });
    expect(tm.getCurrentUser()).toMatchObject({
      id: 'u-merge',
      email: 'u@example.com',
      displayName: 'Merged Name',
    });

    // Simulate fallback refresh waiter settled directly via consumeFallbackRefreshResult
    (tm as any).storage.setItem((tm as any).keys.refreshTokenKey, 'r-merge');
    (tm as any).accessToken = null;
    const origBc = (tm as any).broadcastChannel;
    (tm as any).broadcastChannel = null;
    const waitPromise = (tm as any).waitForRefreshResult();
    const freshToken = makeJwt({ sub: 'u-merge' });
    (tm as any).consumeFallbackRefreshResult(JSON.stringify({
      accessToken: freshToken,
      timestamp: Date.now(),
    }));
    await expect(waitPromise).resolves.toBe(freshToken);
    (tm as any).broadcastChannel = origBc;
    tm.destroy();
  });

  it('chunks ClientAnalytics.sendBeacon payloads into <= 100 event batches', () => {
    const sentBatches: number[] = [];
    vi.stubGlobal('navigator', {
      sendBeacon: vi.fn((_url: string, blob: Blob) => {
        // Track count via queued mock — Blob size > 0; check call count & slice via mock wrapper
        sentBatches.push(blob.size);
        return true;
      }),
    });
    const http = new HttpClient({ baseUrl: 'http://localhost:8688' });
    const analytics = new ClientAnalytics(http, 'http://localhost:8688');
    (analytics as any).queue = Array.from({ length: 205 }, (_, i) => ({
      name: `evt-${i}`,
      timestamp: Date.now(),
    }));
    (analytics as any).sendBeacon();
    expect(sentBatches).toHaveLength(3);
    analytics.destroy();
  });

  it('preserves server control capability flags on RoomCollabClient and rejects waitForRoomConnection when closed', async () => {
    let connState: any = 'idle';
    let controlHandler: ((payload: unknown, meta: any) => void) | null = null;
    let syncHandler: ((members: any[]) => void) | null = null;
    const sub = () => Object.assign(() => {}, { unsubscribe: () => {} });
    const fakeRoom = {
      join: vi.fn(async () => {}),
      leave: vi.fn(() => { connState = 'disconnected'; }),
      getConnectionState: () => connState,
      members: {
        list: () => [],
        current: () => ({ memberId: 'm1', userId: 'u1', state: {} }),
        awaitCurrent: vi.fn(async () => null),
        setState: vi.fn(async () => {}),
        clearState: vi.fn(async () => {}),
        onSync: (h: any) => { syncHandler = h; return sub(); },
        onJoin: () => sub(),
        onLeave: () => sub(),
        onStateChange: () => sub(),
      },
      signals: {
        send: vi.fn(async () => {}),
        sendTo: vi.fn(async () => {}),
        on: (event: string, h: any) => {
          if (event === 'collab.control') controlHandler = h;
          return sub();
        },
      },
      session: {
        onReconnect: () => sub(),
        onConnectionStateChange: () => sub(),
        onRecoveryFailure: () => sub(),
      },
    };

    const collab = createRoomCollab(fakeRoom as any, { format: 'yjs', key: 'doc', initialMode: 'editable' });
    await expect((collab as any).waitForRoomConnection()).rejects.toMatchObject({ status: 400 });

    connState = 'connected';
    await collab.join();
    controlHandler?.({ format: 'yjs', key: 'doc', mode: 'read_only', capabilityFingerprint: 'fp-1' }, { serverSent: true });
    expect(collab.getMode()).toBe('read_only');
    expect(collab.getCapabilityFingerprint()).toBe('fp-1');

    // A member sync without __collab_meta must not clobber server-pushed read_only/fp-1
    syncHandler?.([]);
    expect(collab.getMode()).toBe('read_only');
    expect(collab.getCapabilityFingerprint()).toBe('fp-1');
    await collab.destroy();
  });

  it('cancels reconnectTimer on DatabaseLiveClient.disconnect and clears all RoomClient handlers on destroy', () => {
    vi.useFakeTimers();
    const tm = new TokenManager('http://localhost:8688');
    tm.setTokens({ accessToken: makeJwt({ sub: 'u-live' }), refreshToken: 'r-live' });
    const live = new DatabaseLiveClient('http://localhost:8688', tm);
    (live as any).connectedChannels.add('dblive:posts');
    const connectSpy = vi.spyOn(live, 'connect');
    (live as any).scheduleReconnect('dblive:posts');
    live.disconnect();
    vi.advanceTimersByTime(60_000);
    expect(connectSpy).not.toHaveBeenCalled();

    const room = new RoomClient('http://localhost:8688', 'room-w5', tm);
    room.members.onSnapshot(() => {});
    room.session.onRecoveryFailure(() => {});
    expect((room as any).memberSnapshotHandlers.length).toBe(1);
    expect((room as any).recoveryFailureHandlers.length).toBe(1);
    room.destroy();
    expect((room as any).memberSnapshotHandlers.length).toBe(0);
    expect((room as any).recoveryFailureHandlers.length).toBe(0);
    tm.destroy();
  });
});
