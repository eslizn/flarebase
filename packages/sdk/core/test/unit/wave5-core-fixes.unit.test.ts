import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DefaultDbApi,
  FunctionsClient,
  HttpClient,
  HttpClientAdapter,
  StorageBucket,
  TableRef,
  type TokenManager,
} from '../../src/index.js';

describe('Wave 5 Core SDK regressions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('encodes single-segment table/record ids once and preserves slashes in storage keys without double-encoding', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      requestedUrls.push(String(input));
      return Response.json({ items: [], total: 0 });
    }));

    const http = new HttpClient({ baseUrl: 'https://api.example.com' });
    const core = new DefaultDbApi(new HttpClientAdapter(http));
    const table = new TableRef(core, 'user events/v1');

    await table.getOne('row/1?x=1');
    const storage = new StorageBucket(http, 'my bucket', core);
    await storage.getMetadata('folder/sub file#1.txt');

    expect(requestedUrls[0]).toBe(
      'https://api.example.com/api/db/tables/user%20events%2Fv1/row%2F1%3Fx%3D1',
    );
    expect(requestedUrls[1]).toBe(
      'https://api.example.com/api/storage/my%20bucket/folder/sub%20file%231.txt/metadata',
    );
  });

  it('preserves query, DELETE body, and captchaToken validation in FunctionsClient.call', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      return Response.json({
        url: String(input),
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const http = new HttpClient({ baseUrl: 'https://api.example.com' });
    const functions = new FunctionsClient(http);

    const deleteRes = await functions.call('items', {
      method: 'DELETE',
      query: { soft: 'true' },
      body: { ids: ['a', 'b'] },
    });
    expect(deleteRes).toEqual({
      url: 'https://api.example.com/api/functions/items?soft=true',
      method: 'DELETE',
      body: { ids: ['a', 'b'] },
    });

    await expect(
      functions.call('items', {
        method: 'POST',
        body: { ok: true },
        captchaToken: '',
      }),
    ).rejects.toThrow();
  });

  it('omits Content-Type on bodyless GET/HEAD and refreshes token once on getRaw and upload 401', async () => {
    let accessToken = 'stale-token';
    let refreshCount = 0;
    const tokenManager: TokenManager = {
      getAccessToken: vi.fn(async (refreshFn) => {
        if (accessToken === 'expired-token' && refreshFn) {
          const next = await refreshFn('r-1');
          accessToken = next.accessToken;
        }
        return accessToken;
      }),
      getRefreshToken: vi.fn(() => 'r-1'),
      setTokens: vi.fn(),
      clearTokens: vi.fn(),
      invalidateAccessToken: vi.fn(() => {
        accessToken = 'expired-token';
      }),
    };

    const observedRequests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    let attempt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      observedRequests.push({ method, url, headers: Object.fromEntries(headers.entries()) });
      if (url.endsWith('/api/auth/refresh')) {
        refreshCount += 1;
        return Response.json({ accessToken: `fresh-token-${refreshCount}`, refreshToken: 'r-2' });
      }
      if (url.includes('/api/storage/') && url.endsWith('/upload')) {
        attempt += 1;
        if (attempt === 1) {
          return Response.json({ message: 'Expired' }, { status: 401 });
        }
        return Response.json({ key: 'a.txt', size: 1 });
      }
      if (method === 'GET' && url.endsWith('/file')) {
        if (headers.get('authorization') === 'Bearer stale-token') {
          return Response.json({ message: 'Expired' }, { status: 401 });
        }
        return new Response('ok', { status: 200 });
      }
      if (method === 'HEAD' && url.endsWith('/missing')) {
        return new Response(null, { status: 404 });
      }
      return Response.json({ ok: true });
    }));

    const http = new HttpClient({ baseUrl: 'https://api.example.com', tokenManager });

    const exists = await http.head('/missing');
    expect(exists).toBe(false);
    const headReq = observedRequests.find((r) => r.method === 'HEAD');
    expect(headReq?.headers['content-type']).toBeUndefined();

    const rawRes = await http.getRaw('/file');
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe('ok');
    expect(refreshCount).toBe(1);
    const getFileReqs = observedRequests.filter((r) => r.method === 'GET' && r.url.endsWith('/file'));
    expect(getFileReqs[0]?.headers['content-type']).toBeUndefined();
    expect(getFileReqs[1]?.headers['authorization']).toBe('Bearer fresh-token-1');

    // Also simulate server returning 401 during upload FormData while cached token is stale
    accessToken = 'stale-token';
    const bucket = new StorageBucket(http, 'uploads');
    const uploaded = await bucket.upload('a.txt', new Blob(['x']));
    expect(uploaded).toEqual({ key: 'a.txt', size: 1 });
    expect(refreshCount).toBe(2);
  });
});
