import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiPaths,
  DefaultDbApi,
  FlareBaseError,
  FunctionsClient,
  HttpClient,
  HttpClientAdapter,
  ResumableUploadError,
  StorageBucket,
  TableRef,
  type IDatabaseLiveSubscriber,
  type TokenManager,
} from '../../src/index.js';

function createFakeTokenManager(initialToken = 'token-1') {
  let accessToken: string | null = initialToken;
  let refreshCount = 0;
  const invalidatedWith: Array<string | undefined> = [];

  const tokenManager: TokenManager = {
    getAccessToken: vi.fn(async (refreshFn) => {
      if (!accessToken && refreshFn) {
        const next = await refreshFn('r-1');
        accessToken = next.accessToken;
      }
      return accessToken;
    }),
    getRefreshToken: vi.fn(() => 'r-1'),
    setTokens: vi.fn((tokens) => {
      accessToken = tokens.accessToken;
    }),
    clearTokens: vi.fn(() => {
      accessToken = null;
    }),
    invalidateAccessToken: vi.fn((failedToken?: string) => {
      invalidatedWith.push(failedToken);
      if (failedToken !== undefined && accessToken !== failedToken) {
        return;
      }
      accessToken = null;
    }),
  };

  return {
    tokenManager,
    getAccessToken: () => accessToken,
    setAccessToken: (token: string | null) => { accessToken = token; },
    getRefreshCount: () => refreshCount,
    bumpRefresh: () => { refreshCount += 1; return `token-${refreshCount + 1}`; },
    invalidatedWith,
  };
}

describe('Audit Batch 3b Core SDK regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('passes failedToken to invalidateAccessToken so stale 401 does not wipe a newer token (P1-22)', async () => {
    const tm = createFakeTokenManager('stale-token');
    let releaseFirst401!: () => void;
    const first401Gate = new Promise<void>((resolve) => {
      releaseFirst401 = resolve;
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      if (url.endsWith('/api/auth/refresh')) {
        const next = tm.bumpRefresh();
        return Response.json({ accessToken: next, refreshToken: 'r-2' });
      }
      if (url.endsWith('/slow')) {
        if (auth === 'Bearer stale-token') {
          await first401Gate;
          return Response.json({ message: 'Expired' }, { status: 401 });
        }
        return Response.json({ ok: true, auth });
      }
      if (auth === 'Bearer stale-token') {
        return Response.json({ message: 'Expired' }, { status: 401 });
      }
      return Response.json({ ok: true, auth });
    }));

    const http = new HttpClient({ baseUrl: 'https://api.example.com', tokenManager: tm.tokenManager });
    const fastPromise = http.get('/fast');
    const slowPromise = http.get('/slow');

    const fastResult = await fastPromise;
    expect(fastResult).toEqual({ ok: true, auth: 'Bearer token-2' });
    expect(tm.getAccessToken()).toBe('token-2');

    releaseFirst401();
    const slowResult = await slowPromise;
    expect(slowResult).toEqual({ ok: true, auth: 'Bearer token-2' });
    expect(tm.invalidatedWith).toEqual(['stale-token', 'stale-token']);
    expect(tm.getRefreshCount()).toBe(1);
    expect(tm.getAccessToken()).toBe('token-2');
  });

  it('preserves subpath mounts and enforces requestTimeoutMs and bounded errors on head/headRaw', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      requestedUrls.push(String(input));
      if (init?.method === 'HEAD' && String(input).endsWith('/error')) {
        return new Response(JSON.stringify({ message: 'Denied' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const http = new HttpClient({ baseUrl: 'https://api.example.com/subpath///' });
    expect(http.getBaseUrl()).toBe('https://api.example.com/subpath');
    await http.get('/api/items');
    await http.getRaw('/api/raw');
    await expect(http.head('/api/storage/b/a.txt')).resolves.toBe(true);
    await expect(http.headRaw('/api/storage/b/error')).rejects.toMatchObject({ status: 403, message: 'Denied' });

    expect(requestedUrls).toEqual([
      'https://api.example.com/subpath/api/items',
      'https://api.example.com/subpath/api/raw',
      'https://api.example.com/subpath/api/storage/b/a.txt',
      'https://api.example.com/subpath/api/storage/b/error',
    ]);

    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })));
    const slowHttp = new HttpClient({ baseUrl: 'https://api.example.com/subpath', requestTimeoutMs: 50 });
    const headPromise = slowHttp.head('/api/storage/b/slow.txt');
    const headAssertion = expect(headPromise).rejects.toMatchObject({ slug: 'request-timeout' });
    await vi.advanceTimersByTimeAsync(60);
    await headAssertion;
  });

  it('retries multipart upload-part once on 401 and preserves completed parts when refresh fails (P1-27)', async () => {
    const partSize = 5 * 1024 * 1024;
    const payload = new Uint8Array(partSize + 1024);

    // Case 1: upload() refreshes once on 401 and succeeds
    const tmOk = createFakeTokenManager('expired-token');
    let part1Attempts = 0;
    let part2Attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      if (url.endsWith('/api/auth/refresh')) {
        return Response.json({ accessToken: 'fresh-token', refreshToken: 'r-2' });
      }
      if (url.includes('/multipart/create')) {
        return Response.json({ uploadId: 'up-1', key: 'big.bin' });
      }
      if (url.includes('/multipart/upload-part')) {
        const partNumber = new URL(url).searchParams.get('partNumber');
        if (partNumber === '1') {
          part1Attempts += 1;
          if (part1Attempts === 1) {
            expect(auth).toBe('Bearer expired-token');
            return Response.json({ message: 'Expired' }, { status: 401 });
          }
          expect(auth).toBe('Bearer fresh-token');
          return Response.json({ etag: 'etag-1' });
        }
        part2Attempts += 1;
        return Response.json({ etag: 'etag-2' });
      }
      if (url.includes('/multipart/complete')) {
        return Response.json({ key: 'big.bin', size: payload.byteLength });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const httpOk = new HttpClient({ baseUrl: 'https://api.example.com', tokenManager: tmOk.tokenManager });
    const bucketOk = new StorageBucket(httpOk, 'files');
    const uploaded = await bucketOk.upload('big.bin', payload);
    expect(uploaded.key).toBe('big.bin');
    expect(part1Attempts).toBe(2);
    expect(part2Attempts).toBe(1);
    expect(tmOk.invalidatedWith).toEqual(['expired-token']);

    // Case 2: resumeUpload() keeps completed parts in ResumableUploadError when refresh fails
    const tmFail = createFakeTokenManager('expired-token');
    vi.spyOn(tmFail.tokenManager, 'getAccessToken').mockImplementation(async (refreshFn) => {
      if (tmFail.getAccessToken() === null && refreshFn) {
        throw new FlareBaseError(401, 'Refresh revoked');
      }
      return tmFail.getAccessToken();
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/uploads/up-resume/parts')) {
        return Response.json({ parts: [{ partNumber: 1, etag: 'etag-1' }] });
      }
      if (url.includes('/multipart/upload-part')) {
        return Response.json({ message: 'Unauthorized' }, { status: 401 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const httpFail = new HttpClient({ baseUrl: 'https://api.example.com', tokenManager: tmFail.tokenManager });
    const bucketFail = new StorageBucket(httpFail, 'files');
    await expect(bucketFail.resumeUpload('big.bin', 'up-resume', payload)).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof ResumableUploadError
        && error.uploadId === 'up-resume'
        && error.failedPartNumber === 2
        && error.completedParts.length === 1
        && error.completedParts[0]!.partNumber === 1
      );
    });
  });

  it('delegates TableRef.search().count() to /search with includeTotal=true and skips null data in onSnapshot', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      requestedUrls.push(String(input));
      return Response.json({ items: [], total: 42 });
    }));

    const http = new HttpClient({ baseUrl: 'https://api.example.com' });
    const core = new DefaultDbApi(new HttpClientAdapter(http));
    const offsetTotal = await new TableRef(core, 'posts')
      .search('hello')
      .page(3)
      .offset(20)
      .select('id', 'title')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .count();

    expect(offsetTotal).toBe(42);
    const offsetParsed = new URL(requestedUrls[0]!);
    expect(offsetParsed.pathname).toBe('/api/db/tables/posts/search');
    expect(offsetParsed.searchParams.get('search')).toBe('hello');
    expect(offsetParsed.searchParams.get('limit')).toBe('1');
    expect(offsetParsed.searchParams.get('includeTotal')).toBe('true');
    for (const stripped of ['after', 'before', 'responseAfter', 'responseBefore', 'maxResponseBytes', 'page', 'offset', 'fields', 'sort']) {
      expect(offsetParsed.searchParams.has(stripped)).toBe(false);
    }

    const cursorTotal = await new TableRef(core, 'posts')
      .search('hello')
      .after('cursor-1')
      .count();
    expect(cursorTotal).toBe(42);
    const cursorParsed = new URL(requestedUrls[1]!);
    expect(cursorParsed.searchParams.has('after')).toBe(false);
    expect(cursorParsed.searchParams.get('includeTotal')).toBe('true');

    vi.useFakeTimers();
    let emit!: (change: { changeType: 'added' | 'modified' | 'removed'; docId: string; data: Record<string, unknown> | null }) => void;
    const live: IDatabaseLiveSubscriber = {
      onSnapshot: (_channel, callback) => {
        emit = callback as typeof emit;
        return Object.assign(() => {}, { unsubscribe: () => {} });
      },
    };
    const snapshots: Array<{ items: unknown[]; changes: { added: unknown[]; modified: unknown[]; removed: unknown[] } }> = [];
    const unsub = new TableRef(core, 'posts', live).onSnapshot((snap) => snapshots.push(snap));

    emit({ changeType: 'added', docId: 'd1', data: null });
    emit({ changeType: 'modified', docId: 'd2', data: null });
    await vi.runAllTimersAsync();
    expect(snapshots).toHaveLength(0);

    emit({ changeType: 'added', docId: 'd3', data: { id: 'd3', title: 'Valid' } });
    await vi.runAllTimersAsync();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.items).toEqual([{ id: 'd3', title: 'Valid' }]);
    unsub();
  });

  it('rejects path traversal and malformed names in FunctionsClient.call and callRaw', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const http = new HttpClient({ baseUrl: 'https://api.example.com' });
    const functions = new FunctionsClient(http);

    for (const bad of ['../admin', 'a/../b', '/leading', 'foo?bar', 'foo#bar', '%2e%2e', ' ', 'a//b']) {
      await expect(functions.call(bad)).rejects.toMatchObject({ status: 400 });
      await expect(functions.callRaw(bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('URL-encodes generated ApiPaths segments while preserving slashes in storage keys', () => {
    expect(ApiPaths.dbGetRecord('a/b', 'id?1')).toBe('/api/db/tables/a%2Fb/id%3F1');
    expect(ApiPaths.downloadFile('my bucket', 'dir/file name.txt')).toBe('/api/storage/my%20bucket/dir/file%20name.txt');
  });
});
