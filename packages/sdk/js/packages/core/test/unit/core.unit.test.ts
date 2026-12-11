/**
 * @flarebase/core — 단위 테스트
 *
 * 테스트 대상: src/table.ts, src/field-ops.ts, src/errors.ts, src/context.ts
 *
 * 실행: cd packages/sdk/js/packages/core && npx vitest run
 *
 * 원칙: 서버 불필요 — 순수 TypeScript 로직만 검증
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  increment,
  deleteField,
  isFieldOp,
  serializeFieldOps,
} from '../../src/field-ops.js';
import { FlareBaseError, networkError, parseErrorResponse } from '../../src/errors.js';

// ─── A. increment / deleteField 생성 ─────────────────────────────────────────

describe('fieldOps — increment', () => {
  it('increment(1).$op === "increment"', () => {
    const op = increment(1);
    expect(op.$op).toBe('increment');
  });

  it('increment(1).value === 1', () => {
    expect(increment(1).value).toBe(1);
  });

  it('increment(-5).value === -5', () => {
    expect(increment(-5).value).toBe(-5);
  });

  it('increment은 isFieldOp 반환 true', () => {
    expect(isFieldOp(increment(3))).toBe(true);
  });

  it('increment(0).value === 0', () => {
    expect(increment(0).value).toBe(0);
  });
});

describe('fieldOps — deleteField', () => {
  it('deleteField().$op === "deleteField"', () => {
    expect(deleteField().$op).toBe('deleteField');
  });

  it('deleteField()는 isFieldOp 반환 true', () => {
    expect(isFieldOp(deleteField())).toBe(true);
  });

  it('deleteField().value === undefined', () => {
    expect(deleteField().value).toBeUndefined();
  });
});

// ─── B. isFieldOp ────────────────────────────────────────────────────────────

describe('isFieldOp', () => {
  it('일반 string → false', () => {
    expect(isFieldOp('hello')).toBe(false);
  });

  it('null → false', () => {
    expect(isFieldOp(null)).toBe(false);
  });

  it('number → false', () => {
    expect(isFieldOp(42)).toBe(false);
  });

  it('빈 객체 → false', () => {
    expect(isFieldOp({})).toBe(false);
  });

  it('{ $op: "increment" } 일반 obj → false (symbol 없음)', () => {
    expect(isFieldOp({ $op: 'increment', value: 1 })).toBe(false);
  });
});

// ─── C. serializeFieldOps ─────────────────────────────────────────────────────

describe('serializeFieldOps', () => {
  it('increment op → { $op, value }로 직렬화', () => {
    const data = { viewCount: increment(3) };
    const result = serializeFieldOps(data as Record<string, unknown>);
    expect(result.viewCount).toEqual({ $op: 'increment', value: 3 });
  });

  it('deleteField op → { $op: "deleteField" }로 직렬화', () => {
    const data = { tempFlag: deleteField() };
    const result = serializeFieldOps(data as Record<string, unknown>);
    expect(result.tempFlag).toEqual({ $op: 'deleteField' });
  });

  it('일반 값은 그대로 통과', () => {
    const data = { title: 'Hello', count: 5 };
    const result = serializeFieldOps(data);
    expect(result.title).toBe('Hello');
    expect(result.count).toBe(5);
  });

  it('혼합 data — op + 일반값 모두 포함', () => {
    const data = { title: 'Post', views: increment(1), oldField: deleteField() };
    const result = serializeFieldOps(data as Record<string, unknown>);
    expect(result.title).toBe('Post');
    expect(result.views).toEqual({ $op: 'increment', value: 1 });
    expect(result.oldField).toEqual({ $op: 'deleteField' });
  });

  it('빈 객체 → 빈 결과', () => {
    expect(serializeFieldOps({})).toEqual({});
  });
});

// ─── D. FlareBaseError ─────────────────────────────────────────────────────────

describe('FlareBaseError', () => {
  it('status + message 저장', () => {
    const err = new FlareBaseError(404, 'Not found');
    expect(err.status).toBe(404);
    expect(err.message).toBe('Not found');
  });

  it('instanceof Error', () => {
    expect(new FlareBaseError(500, 'err') instanceof Error).toBe(true);
  });

  it('instanceof FlareBaseError', () => {
    expect(new FlareBaseError(403, 'Forbidden') instanceof FlareBaseError).toBe(true);
  });

  it('name === "FlareBaseError"', () => {
    expect(new FlareBaseError(400, 'bad').name).toBe('FlareBaseError');
  });

  it('data 필드 선택적 저장', () => {
    const err = new FlareBaseError(422, 'Validation', { field: 'email' });
    expect(err.data).toEqual({ field: 'email' });
  });
});

// ─── E. parseErrorResponse ────────────────────────────────────────────────────

describe('parseErrorResponse', () => {
  it('preserves semantic auth errors across server versions without interpreting arbitrary error text', () => {
    const body = { message: 'Token expired.', error: 'TOKEN_EXPIRED' };
    expect(parseErrorResponse(401, body)).toMatchObject({ code: 401, slug: 'token-expired' });
    expect(parseErrorResponse(401, { ...body, slug: 'explicit-slug' }).slug).toBe('explicit-slug');
    expect(parseErrorResponse(503, { error: 'AUTH_AUTHORITY_UNAVAILABLE' }).slug).toBe('auth-authority-unavailable');
    expect(parseErrorResponse(401, { error: 'Custom provider message' }).slug).toBeUndefined();
  });

  it('status 404 → FlareBaseError(404)', () => {
    const err = parseErrorResponse(404, { message: 'Not found' });
    expect(err.status).toBe(404);
  });

  it('body.message 보존', () => {
    const err = parseErrorResponse(400, { message: 'Bad input' });
    expect(err.message).toContain('Bad input');
  });

  it('body null → 기본 메시지 사용', () => {
    const err = parseErrorResponse(500, null);
    expect(err.status).toBe(500);
    expect(typeof err.message).toBe('string');
  });

  it('body string → 기본 메시지 사용', () => {
    const err = parseErrorResponse(403, 'forbidden text');
    expect(err.status).toBe(403);
    expect(err.message).toBe('forbidden text');
  });

  it('body.data → err.data에 보존', () => {
    const err = parseErrorResponse(422, { message: 'Val', data: { field: 'x' } });
    expect(err.data).toEqual({ field: 'x' });
  });

  it('body.detail 을 message fallback으로 사용', () => {
    const err = parseErrorResponse(422, { detail: 'Missing email' });
    expect(err.message).toBe('Missing email');
  });

  it('status fallback 메시지는 상태별 힌트를 포함한다', () => {
    const err = parseErrorResponse(403, null);
    expect(err.message).toBe('Forbidden. The request was blocked by access rules or missing permissions.');
  });
});

describe('TableRef', () => {
  it('getList() returns list result', async () => {
    const table = new TableRef<{ id: string }>(
      {
        dbListRecords: async () => ({
          items: [{ id: 'post-1' }],
          total: 1,
          page: 1,
          perPage: 20,
        }),
      } as any,
      'posts',
    );

    const result = await table.getList();
    expect(result.items[0]?.id).toBe('post-1');
    expect(result.total).toBe(1);
  });

  it('select() forwards a compact fields projection and preserves query chaining', async () => {
    const dbListRecords = vi.fn().mockResolvedValue({
      items: [{ id: 'post-1', title: 'Hello' }],
      total: 1,
      page: 1,
      perPage: 10,
    });
    const table = new TableRef<{ id: string; title: string; metadata: Record<string, unknown> }>(
      { dbListRecords } as any,
      'posts',
    );

    const result = await table
      .select('id', 'title', 'title')
      .where('id', '==', 'post-1')
      .limit(10)
      .getList();

    expect(result.items).toEqual([{ id: 'post-1', title: 'Hello' }]);
    expect(dbListRecords).toHaveBeenCalledWith('posts', {
      fields: 'id,title',
      filter: JSON.stringify([['id', '==', 'post-1']]),
      limit: '10',
    });
  });

  it('includeTotal() composes immutably and emits exact opt-in/opt-out wire flags', async () => {
    const dbListRecords = vi.fn().mockResolvedValue({
      items: [{ id: 'post-1' }],
      total: null,
      page: 1,
      perPage: 10,
    });
    const table = new TableRef<{ id: string; status: string }>(
      { dbListRecords } as any,
      'posts',
    );
    const bounded = table
      .where('status', '==', 'pending')
      .select('id')
      .orderBy('id', 'asc')
      .limit(10)
      .includeTotal(false);

    expect(bounded).not.toBe(table);
    await bounded.getList();
    expect(dbListRecords).toHaveBeenLastCalledWith('posts', {
      fields: 'id',
      filter: JSON.stringify([['status', '==', 'pending']]),
      sort: 'id:asc',
      limit: '10',
      includeTotal: 'false',
    });

    const counted = table.limit(10).includeTotal(true);
    expect(counted).not.toBe(table);
    await counted.getList();
    expect(dbListRecords).toHaveBeenLastCalledWith('posts', {
      limit: '10',
      includeTotal: 'true',
    });

    await table.limit(10).getList();
    expect(dbListRecords).toHaveBeenLastCalledWith('posts', {
      limit: '10',
    });
  });

  it('maxResponseBytes composes immutably and forwards bounded list/search cursors', async () => {
    const cursor = '~flarebase-response-cursor-v1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const dbSearchRecords = vi.fn().mockResolvedValue({
      items: [{ id: 'post-2', title: '한글🙂' }],
      total: 2,
      hasMore: false,
      cursor,
      page: null,
      perPage: 10,
      returnedBytes: 244,
      cursorExpiresAt: '2026-07-23T00:00:00.000Z',
    });
    const table = new TableRef<{ id: string; title: string }>(
      { dbSearchRecords } as any,
      'posts',
    );
    const bounded = table
      .search('hello')
      .select('id', 'title')
      .limit(10)
      .includeTotal(false)
      .maxResponseBytes(4096)
      .after(cursor);

    expect(bounded).not.toBe(table);
    await expect(bounded.getList()).resolves.toMatchObject({
      returnedBytes: 244,
      cursorExpiresAt: '2026-07-23T00:00:00.000Z',
    });
    expect(dbSearchRecords).toHaveBeenCalledWith('posts', {
      fields: 'id,title',
      sort: 'id:asc',
      limit: '10',
      includeTotal: 'false',
      maxResponseBytes: '4096',
      responseAfter: cursor,
      search: 'hello',
    });

    const dbListRecords = vi.fn().mockResolvedValue({ items: [], total: 0 });
    await new TableRef({ dbListRecords } as any, 'posts').limit(10).getList();
    expect(dbListRecords).toHaveBeenCalledWith('posts', { limit: '10' });
  });

  it('rejects bounded offset, unstable ordering, missing id projection, and unsafe limits', async () => {
    const dbListRecords = vi.fn();
    const table = new TableRef<{ id: string; title: string }>({ dbListRecords } as any, 'posts');

    expect(() => table.maxResponseBytes(511)).toThrow(/at least 512/);
    await expect(table.offset(1).maxResponseBytes(512).getList()).rejects.toThrow(/keyset pagination/);
    await expect(table.select('title').maxResponseBytes(512).getList()).rejects.toThrow(/include id/);
    await expect(table.orderBy('title').maxResponseBytes(512).getList()).rejects.toThrow(/orderBy\('id'/);
    expect(dbListRecords).not.toHaveBeenCalled();
  });

  it('select() rejects an empty projection before network I/O', () => {
    const dbListRecords = vi.fn();
    const table = new TableRef<{ id: string }>(
      { dbListRecords } as any,
      'posts',
    );

    expect(() => table.select()).toThrow(/one or more valid field names/);
    expect(dbListRecords).not.toHaveBeenCalled();
  });

  it('does not expose raw SQL on table references', () => {
    expect(new TableRef({} as never, 'posts')).not.toHaveProperty('sql');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// EXPANDED TESTS — Phase 2 additions below
// ═══════════════════════════════════════════════════════════════════════════════

import { HttpClient } from '../../src/http.js';
import {
  TableRef,
  DocRef,
  OrBuilder,
  type ListResult,
  type BatchByFilterResult,
} from '../../src/table.js';
import { StorageBucket, StorageClient } from '../../src/storage.js';
import { DefaultDbApi } from '../../src/generated/api-core.js';
import { HttpClientAdapter } from '../../src/transport-adapter.js';
import type { ITokenManager, ITokenPair } from '../../src/types.js';

// ─── G. HttpClient — constructor & URL handling ─────────────────────────────

describe('HttpClient — constructor', () => {
  it('trailing slash stripped from baseUrl', () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:8688/', });
    expect(client.getBaseUrl()).toBe('http://localhost:8688');
  });

  it('baseUrl without trailing slash unchanged', () => {
    const client = new HttpClient({ baseUrl: 'https://example.com', });
    expect(client.getBaseUrl()).toBe('https://example.com');
  });

  it('getBaseUrl returns resolved URL', () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:3000', });
    expect(client.getBaseUrl()).toBe('http://localhost:3000');
  });

  it('serviceKey stored (no browser warning in Node)', () => {
    // In Node.js (vitest), window is undefined — no warning expected
    expect(() =>
      new HttpClient({ baseUrl: 'http://localhost', serviceKey: 'sk-test', })
    ).not.toThrow();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('HttpClient — bounded non-JSON error responses', () => {
  it('preserves a plain-text worker-loss 503 while JSON and empty controls keep their messages', async () => {
    const cases = [
      {
        body: '{"message":"Structured service failure."}',
        contentType: 'application/json',
        expected: 'Structured service failure.',
      },
      {
        body: null,
        contentType: null,
        expected: 'Server error. Check the FlareBase server logs and retry.',
      },
      {
        body: 'The local worker connection was lost. This request was not retried.',
        contentType: 'text/plain; charset=utf-8',
        expected: 'The local worker connection was lost. This request was not retried.',
      },
      {
        body: 'x'.repeat((64 * 1024) + 1),
        contentType: 'text/plain; charset=utf-8',
        expected: 'Server error. Check the FlareBase server logs and retry.',
      },
    ] as const;

    for (const testCase of cases) {
      const client = new HttpClient({ baseUrl: 'https://api.example.test', });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(testCase.body, {
          status: 503,
          headers: testCase.contentType ? { 'Content-Type': testCase.contentType } : {},
        }),
      );

      await expect(client.post('/api/functions/file-mutation', {
        action: 'completeUpload',
      })).rejects.toMatchObject({
        code: 503,
        message: testCase.expected,
      });
    }
  });
});

describe('HttpClient — bodyless JSON requests', () => {
  it('puts function CAPTCHA tokens in the dedicated header and never in the URL/body', async () => {
    const client = new HttpClient({ baseUrl: 'https://api.example.test', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"ok":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.requestFunction(
      'POST',
      '/api/functions/protected',
      { value: 1 },
      undefined,
      'synthetic-captcha-token',
    );

    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    const headers = (options?.headers ?? {}) as Record<string, string>;
    expect(url).toBe('https://api.example.test/api/functions/protected');
    expect(headers['X-FlareBase-Captcha-Token']).toBe('synthetic-captcha-token');
    expect(options?.body).toBe('{"value":1}');
    expect(String(url)).not.toContain('synthetic-captcha-token');
  });

  it('rejects invalid function CAPTCHA tokens before network I/O', async () => {
    const client = new HttpClient({ baseUrl: 'https://api.example.test', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(client.requestFunction(
      'GET',
      '/api/functions/protected',
      undefined,
      undefined,
      'x'.repeat(2049),
    )).rejects.toThrow(/at most 2048/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never replays a single-use function CAPTCHA token after transport failure', async () => {
    const client = new HttpClient({ baseUrl: 'https://api.example.test', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('synthetic connection reset'),
    );

    await expect(client.requestFunction(
      'POST',
      '/api/functions/protected',
      { operationId: 'synthetic-op' },
      undefined,
      'single-use-captcha-token',
    )).rejects.toThrow(/could not reach/);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([401, 429])(
    'never replays a single-use function CAPTCHA token after HTTP %s',
    async (status) => {
      const client = new HttpClient({ baseUrl: 'https://api.example.test', });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('{"message":"retry explicitly"}', {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(client.requestFunction(
        'POST',
        '/api/functions/protected',
        { operationId: 'synthetic-op' },
        undefined,
        'single-use-captcha-token',
      )).rejects.toBeDefined();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('postPublic() without body omits Content-Type and request body', async () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:8688', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.postPublic('/api/auth/signin/anonymous');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, options] = fetchSpy.mock.calls[0] ?? [];
    const headers = (options?.headers ?? {}) as Record<string, string>;
    expect(headers['Content-Type']).toBeUndefined();
    expect(options?.body).toBeUndefined();
  });

  it('postPublic() with body still sends JSON payload and Content-Type', async () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:8688', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.postPublic('/api/auth/signin/anonymous', {});

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, options] = fetchSpy.mock.calls[0] ?? [];
    const headers = (options?.headers ?? {}) as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(options?.body).toBe('{}');
  });

  it('does not send legacy context headers even when context is set', async () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:8688', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('/api/db/tables/posts');

    const [, options] = fetchSpy.mock.calls[0] ?? [];
    const headers = (options?.headers ?? {}) as Record<string, string>;
    expect(headers['X-FlareBase-Context']).toBeUndefined();
  });
});

describe('Generated OAuth request contracts', () => {
  it('preserves the exact legacy two-argument transport call when optional input is omitted', async () => {
    const transport = {
      request: vi.fn().mockResolvedValue({}),
      head: vi.fn().mockResolvedValue(true),
    };
    const core = new DefaultDbApi(transport);

    await core.oauthRedirect('google');
    await core.oauthLinkStart('google');

    expect(transport.request).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/api/auth/oauth/google',
    );
    expect(transport.request).toHaveBeenNthCalledWith(
      2,
      'POST',
      '/api/auth/oauth/link/google',
    );
  });

  it('forwards documented redirect query and link-start body inputs', async () => {
    const transport = {
      request: vi.fn().mockResolvedValue({}),
      head: vi.fn().mockResolvedValue(true),
    };
    const core = new DefaultDbApi(transport);
    const query = {
      redirect_url: 'https://app.example.com/auth/callback',
      oauth_recovery_nonce: 'ab'.repeat(32),
    };
    const body = {
      redirectUrl: 'https://app.example.com/auth/callback',
      oauthRecoveryNonce: 'cd'.repeat(32),
    };

    await core.oauthRedirect('google', query);
    await core.oauthLinkStart('google', body);

    expect(transport.request).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/api/auth/oauth/google',
      { query },
    );
    expect(transport.request).toHaveBeenNthCalledWith(
      2,
      'POST',
      '/api/auth/oauth/link/google',
      { body },
    );
  });
});

describe('HttpClient — 401 retry', () => {
  it('invalidates the cached access token before retrying with refreshed credentials', async () => {
    let accessToken = 'stale-access-token';
    let refreshToken = 'refresh-token';

    const tokenManager: ITokenManager = {
      getAccessToken: vi.fn(async (refreshFn?: (refreshToken: string) => Promise<ITokenPair>) => {
        if (accessToken) return accessToken;
        if (!refreshFn || !refreshToken) return null;
        const tokens = await refreshFn(refreshToken);
        tokenManager.setTokens(tokens);
        return tokens.accessToken;
      }),
      getRefreshToken: () => refreshToken,
      invalidateAccessToken: vi.fn(() => {
        accessToken = '';
      }),
      setTokens: vi.fn((tokens: ITokenPair) => {
        accessToken = tokens.accessToken;
        refreshToken = tokens.refreshToken;
      }),
      clearTokens: vi.fn(() => {
        accessToken = '';
        refreshToken = '';
      }),
    };

    const client = new HttpClient({
      baseUrl: 'http://localhost:8688',
      tokenManager,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Unauthorized.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          accessToken: 'fresh-access-token',
          refreshToken: 'fresh-refresh-token',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const result = await client.get<{ ok: boolean }>('/api/protected');

    expect(result).toEqual({ ok: true });
    expect(tokenManager.invalidateAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    const firstHeaders = (fetchSpy.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    const refreshHeaders = (fetchSpy.mock.calls[1]?.[1]?.headers ?? {}) as Record<string, string>;
    const retryHeaders = (fetchSpy.mock.calls[2]?.[1]?.headers ?? {}) as Record<string, string>;

    expect(firstHeaders.Authorization).toBe('Bearer stale-access-token');
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('http://localhost:8688/api/auth/refresh');
    expect(refreshHeaders.Authorization).toBeUndefined();
    expect(retryHeaders.Authorization).toBe('Bearer fresh-access-token');
  });

  it('includes refresh failure details when retrying a 401 response cannot refresh the session', async () => {
    let accessToken = 'stale-access-token';
    let refreshToken = 'refresh-token';

    const tokenManager: ITokenManager = {
      // The 401 handler routes its forced refresh through getAccessToken's
      // refreshFn (the deduped/leader-elected path), so the fake honours it.
      getAccessToken: vi.fn(async (refreshFn?: (refreshToken: string) => Promise<ITokenPair>) => {
        if (accessToken) return accessToken;
        if (!refreshFn || !refreshToken) return null;
        const tokens = await refreshFn(refreshToken);
        tokenManager.setTokens(tokens);
        return tokens.accessToken;
      }),
      getRefreshToken: vi.fn(() => refreshToken),
      invalidateAccessToken: vi.fn(() => {
        accessToken = '';
      }),
      setTokens: vi.fn((tokens: ITokenPair) => {
        accessToken = tokens.accessToken;
        refreshToken = tokens.refreshToken;
      }),
      clearTokens: vi.fn(() => {
        accessToken = '';
        refreshToken = '';
      }),
    };

    const client = new HttpClient({
      baseUrl: 'http://localhost:8688',
      tokenManager,
    });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Unauthorized.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Refresh token expired.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Missing auth token.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    await expect(client.get('/api/protected')).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining('Token refresh also failed: Refresh token expired.'),
    });
    expect(tokenManager.invalidateAccessToken).toHaveBeenCalledTimes(1);
  });
});

describe('HttpClient — network failures', () => {
  it('surfaces actionable request context when fetch cannot reach the server', async () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:8688', });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8688'));

    await expect(client.get('/api/posts')).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining('GET /api/posts could not reach http://localhost:8688'),
    });
  });

  it('does not automatically replay a mutation after an ambiguous transport failure', async () => {
    const client = new HttpClient({ baseUrl: 'http://localhost:8688', });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('synthetic connection reset'),
    );

    await expect(client.post('/api/functions/create-record', { id: 'record-1' }))
      .rejects.toMatchObject({ status: 0, slug: 'network-error' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('returns a typed deadline error when a bounded JSON response body stalls', async () => {
    vi.useFakeTimers();
    const stalledBody = new ReadableStream<Uint8Array>({ start() { /* never close */ } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(stalledBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = new HttpClient({
      baseUrl: 'http://localhost:8688',
      requestTimeoutMs: 1_000,
    });

    const outcome = client.post('/api/functions/create-record', { id: 'record-1' }).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(999);
    let settled = false;
    void outcome.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(outcome).resolves.toMatchObject({
      status: 0,
      slug: 'request-timeout',
      message: expect.stringContaining('confirm its state before retrying'),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid default request deadlines before network I/O', async () => {
    expect(() => new HttpClient({
      baseUrl: 'http://localhost:8688',
      requestTimeoutMs: 0,
    })).toThrow(/requestTimeoutMs/);
  });
});

// ─── H. TableRef — immutable chaining ───────────────────────────────────────

describe('TableRef — immutable chaining', () => {
  const client = new HttpClient({ baseUrl: 'http://localhost:8688', });
  const core = new DefaultDbApi(new HttpClientAdapter(client));

  it('where() returns new instance', () => {
    const t1 = new TableRef(core, 'posts');
    const t2 = t1.where('status', '==', 'published');
    expect(t1).not.toBe(t2);
  });

  it('chained where preserves previous filters', () => {
    const t1 = new TableRef(core, 'posts');
    const t2 = t1.where('a', '==', 1).where('b', '>', 2);
    expect(t2).toBeTruthy();
    // t1 should not be affected
    expect(t1).not.toBe(t2);
  });

  it('orderBy returns new instance', () => {
    const t = new TableRef(core, 'posts');
    const t2 = t.orderBy('createdAt', 'desc');
    expect(t).not.toBe(t2);
  });

  it('orderBy default direction is asc', () => {
    const t = new TableRef(core, 'posts');
    const t2 = t.orderBy('title');
    expect(t2).toBeTruthy(); // no error
  });

  it('limit returns new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.limit(10)).not.toBe(t);
  });

  it('offset returns new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.offset(20)).not.toBe(t);
  });

  it('page returns new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.page(3)).not.toBe(t);
  });

  it('includeTotal returns a new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.includeTotal(false)).not.toBe(t);
  });

  it('maxResponseBytes returns a new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.maxResponseBytes(512)).not.toBe(t);
  });

  it('search returns new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.search('hello')).not.toBe(t);
  });

  it('select returns a new instance', () => {
    const t = new TableRef<{ id: string; title: string }>(core, 'posts');
    expect(t.select('id', 'title')).not.toBe(t);
  });

  it('after returns new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.after('cursor-abc')).not.toBe(t);
  });

  it('before returns new instance', () => {
    const t = new TableRef(core, 'posts');
    expect(t.before('cursor-xyz')).not.toBe(t);
  });

  it('or returns new instance', () => {
    const t = new TableRef(core, 'posts');
    const t2 = t.or(q => q.where('a', '==', 1));
    expect(t).not.toBe(t2);
  });

  it('full chain builds without error', () => {
    const t = new TableRef(core, 'posts');
    const query = t
      .where('status', '==', 'published')
      .where('views', '>', 100)
      .orderBy('createdAt', 'desc')
      .select('id', 'title')
      .limit(20);
    expect(query).toBeTruthy();
  });

  it('doc() returns DocRef', () => {
    const t = new TableRef(core, 'posts');
    const doc = t.doc('id-123');
    expect(doc).toBeInstanceOf(DocRef);
  });
});

describe('TableRef.onSnapshot', () => {
  function createDatabaseLiveHarness() {
    let changeHandler:
      | ((change: { changeType: 'added' | 'modified' | 'removed'; data: unknown; docId: string }) => void)
      | undefined;

    return {
      subscriber: {
        onSnapshot: vi.fn((_channel, callback) => {
          changeHandler = callback as typeof changeHandler;
          return { unsubscribe: vi.fn() };
        }),
      },
      emit(change: { changeType: 'added' | 'modified' | 'removed'; data: unknown; docId: string }) {
        if (!changeHandler) {
          throw new Error('database-live callback was not registered');
        }
        changeHandler(change);
      },
    };
  }

  it('cancels batched and late deliveries on unsubscribe', () => {
    vi.useFakeTimers();
    const live = createDatabaseLiveHarness();
    const callback = vi.fn();
    const sub = new TableRef({} as never, 'posts', live.subscriber as never).onSnapshot(callback);
    const event = { changeType: 'added' as const, docId: 'a', data: { id: 'a' } };
    live.emit(event);
    sub.unsubscribe();
    live.emit(event);
    vi.runAllTimers();
    expect(callback).not.toHaveBeenCalled();
    sub();
    expect(live.subscriber.onSnapshot.mock.results[0]!.value.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('uses numeric range comparisons and accepts the not-in alias without a custom matcher', () => {
    vi.useFakeTimers();
    const live = createDatabaseLiveHarness();
    const callback = vi.fn();
    new TableRef({} as never, 'posts', live.subscriber as never)
      .where('n', '>', 1).where('id', 'not-in', ['excluded']).onSnapshot(callback);
    for (const [id, n] of [['keep', 2], ['str', '3'], ['excluded', 4]] as const) {
      live.emit({ changeType: 'added', docId: id, data: { id, n } });
    }
    vi.runAllTimers();
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ items: [{ id: 'keep', n: 2 }] }));
  });

  it('uses server-side filtering by default for filtered subscriptions', () => {
    const live = createDatabaseLiveHarness();

    new TableRef<Record<string, unknown>>({} as never, 'posts', live.subscriber as never)
      .where('status', '==', 'published')
      .onSnapshot(() => {});

    expect(live.subscriber.onSnapshot).toHaveBeenCalledWith(
      'dblive:posts',
      expect.any(Function),
      undefined,
      [['status', '==', 'published']],
      [],
    );
  });

  it('applies client-side operators and OR filters by default', async () => {
    vi.useFakeTimers();
    const live = createDatabaseLiveHarness();
    const snapshots: Array<{
      items: Array<Record<string, unknown>>;
      changes: {
        added: Array<Record<string, unknown>>;
        modified: Array<Record<string, unknown>>;
        removed: Array<Record<string, unknown>>;
      };
    }> = [];

    new TableRef<Record<string, unknown>>({} as never, 'posts', live.subscriber as never)
      .where('score', '>', 10)
      .or((query) =>
        query
          .where('status', '==', 'featured')
          .where('tags', 'contains-any', ['hot']),
      )
      .onSnapshot((snapshot) => {
        snapshots.push(snapshot);
      });

    const matchingDoc = { id: 'post-1', score: 12, status: 'draft', tags: ['hot'] };
    live.emit({ changeType: 'added', docId: 'post-1', data: matchingDoc });
    live.emit({ changeType: 'added', docId: 'post-2', data: { id: 'post-2', score: 12, status: 'draft', tags: ['cold'] } });
    live.emit({ changeType: 'added', docId: 'post-3', data: { id: 'post-3', score: 8, status: 'featured', tags: ['hot'] } });

    await vi.runAllTimersAsync();

    expect(snapshots).toEqual([{
      items: [matchingDoc],
      changes: {
        added: [matchingDoc],
        modified: [],
        removed: [],
      },
    }]);
  });

  it('keeps client-side null equality and inequality filters complementary', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const equalLive = createDatabaseLiveHarness();
    const notEqualLive = createDatabaseLiveHarness();
    const equalSnapshots: string[][] = [];
    const notEqualSnapshots: string[][] = [];

    new TableRef<Record<string, unknown>>(
      {} as never,
      'schedules',
      equalLive.subscriber as never,
    )
      .where('nextRunAt', '==', null)
      .onSnapshot((snapshot) => {
        equalSnapshots.push(snapshot.items.map((item) => String(item.id)));
      }, { serverFilter: false });

    new TableRef<Record<string, unknown>>(
      {} as never,
      'schedules',
      notEqualLive.subscriber as never,
    )
      .where('nextRunAt', '!=', null)
      .onSnapshot((snapshot) => {
        notEqualSnapshots.push(snapshot.items.map((item) => String(item.id)));
      }, { serverFilter: false });

    const nullRow = { id: 'null-next', nextRunAt: null };
    const futureRow = { id: 'future-next', nextRunAt: '2026-07-24T00:00:00.000Z' };
    equalLive.emit({ changeType: 'added', docId: 'null-next', data: nullRow });
    equalLive.emit({ changeType: 'added', docId: 'future-next', data: futureRow });
    notEqualLive.emit({ changeType: 'added', docId: 'null-next', data: nullRow });
    notEqualLive.emit({ changeType: 'added', docId: 'future-next', data: futureRow });

    await vi.runAllTimersAsync();

    expect(equalSnapshots).toEqual([['null-next']]);
    expect(notEqualSnapshots).toEqual([['future-next']]);
  });

  it('emits removed when a tracked item stops matching client-side filters', async () => {
    vi.useFakeTimers();
    const live = createDatabaseLiveHarness();
    const snapshots: Array<{
      items: Array<Record<string, unknown>>;
      changes: {
        added: Array<Record<string, unknown>>;
        modified: Array<Record<string, unknown>>;
        removed: Array<Record<string, unknown>>;
      };
    }> = [];

    new TableRef<Record<string, unknown>>({} as never, 'posts', live.subscriber as never)
      .where('score', '>', 10)
      .onSnapshot((snapshot) => {
        snapshots.push(snapshot);
      });

    const matchingDoc = { id: 'post-1', score: 11 };
    const nonMatchingDoc = { id: 'post-1', score: 9 };

    live.emit({ changeType: 'added', docId: 'post-1', data: matchingDoc });
    await vi.runAllTimersAsync();

    live.emit({ changeType: 'modified', docId: 'post-1', data: nonMatchingDoc });
    await vi.runAllTimersAsync();

    expect(snapshots).toEqual([
      {
        items: [matchingDoc],
        changes: {
          added: [matchingDoc],
          modified: [],
          removed: [],
        },
      },
      {
        items: [],
        changes: {
          added: [],
          modified: [],
          removed: [nonMatchingDoc],
        },
      },
    ]);
  });

  it('warns once in development when filtered table subscriptions force client-side filtering', () => {
    const live = createDatabaseLiveHarness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    new TableRef<Record<string, unknown>>({} as never, 'warnings', live.subscriber as never)
      .where('status', '==', 'published')
      .onSnapshot(() => {}, { serverFilter: false });

    new TableRef<Record<string, unknown>>({} as never, 'warnings', live.subscriber as never)
      .where('status', '==', 'published')
      .onSnapshot(() => {}, { serverFilter: false });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[FlareBase] warnings onSnapshot() is using client-side filtering. ' +
      'Remove { serverFilter: false } to use server-side filtering by default.',
    );
  });
});

// ─── I. ListResult structure ────────────────────────────────────────────────

describe('ListResult — type validation', () => {
  it('empty ListResult has correct shape', () => {
    const result: ListResult<unknown> = {
      items: [],
      total: null,
      page: null,
      perPage: null,
      hasMore: null,
      cursor: null,
    };
    expect(Array.isArray(result.items)).toBe(true);
    expect(result.total).toBeNull();
  });

  it('offset mode ListResult', () => {
    const result: ListResult<{ id: string }> = {
      items: [{ id: '1' }],
      total: 100,
      page: 1,
      perPage: 10,
      hasMore: null,
      cursor: null,
    };
    expect(result.total).toBe(100);
    expect(result.page).toBe(1);
    expect(result.items).toHaveLength(1);
  });

  it('cursor mode ListResult', () => {
    const result: ListResult<{ id: string }> = {
      items: [{ id: 'a' }],
      total: null,
      page: null,
      perPage: null,
      hasMore: true,
      cursor: 'cur-abc',
    };
    expect(result.hasMore).toBe(true);
    expect(result.cursor).toBe('cur-abc');
  });
});

// ─── J. BatchByFilterResult structure ───────────────────────────────────────

describe('BatchByFilterResult — type validation', () => {
  it('success result shape', () => {
    const result: BatchByFilterResult = {
      totalProcessed: 10,
      totalSucceeded: 10,
      errors: [],
    };
    expect(result.totalProcessed).toBe(10);
    expect(result.errors).toHaveLength(0);
  });

  it('partial failure result shape', () => {
    const result: BatchByFilterResult = {
      totalProcessed: 10,
      totalSucceeded: 5,
      errors: [{ chunkIndex: 1, chunkSize: 500, error: new FlareBaseError(500, 'fail') }],
    };
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].chunkIndex).toBe(1);
  });
});

// ─── K. OrBuilder ───────────────────────────────────────────────────────────

describe('OrBuilder — filter construction', () => {
  it('empty builder has no filters', () => {
    const ob = new OrBuilder();
    expect(ob.getFilters()).toHaveLength(0);
  });

  it('single where adds one filter', () => {
    const ob = new OrBuilder();
    ob.where('status', '==', 'draft');
    expect(ob.getFilters()).toHaveLength(1);
    expect(ob.getFilters()[0]).toEqual(['status', '==', 'draft']);
  });

  it('chained where accumulates filters', () => {
    const ob = new OrBuilder();
    ob.where('a', '==', 1).where('b', '>', 2).where('c', 'contains', 'hello');
    expect(ob.getFilters()).toHaveLength(3);
  });

  it('getFilters returns copy (not reference)', () => {
    const ob = new OrBuilder();
    ob.where('x', '==', 1);
    const f1 = ob.getFilters();
    const f2 = ob.getFilters();
    expect(f1).not.toBe(f2);
    expect(f1).toEqual(f2);
  });

  it('all operators supported: ==, !=, >, <, >=, <=, contains, in, not in', () => {
    const ob = new OrBuilder();
    ob.where('a', '==', 1)
      .where('b', '!=', 2)
      .where('c', '>', 3)
      .where('d', '<', 4)
      .where('e', '>=', 5)
      .where('f', '<=', 6)
      .where('g', 'contains', 'text')
      .where('h', 'in', [1, 2])
      .where('i', 'not in', [3, 4]);
    expect(ob.getFilters()).toHaveLength(9);
  });
});

// ─── L. StorageBucket — URL construction ────────────────────────────────────

describe('StorageBucket — URL & method signatures', () => {
  const httpClient = new HttpClient({ baseUrl: 'http://localhost:8688', });

  it('getUrl builds correct URL', () => {
    const bucket = new StorageBucket(httpClient, 'avatars');
    const url = bucket.getUrl('profile.png');
    expect(url).toBe('http://localhost:8688/api/storage/avatars/profile.png');
  });

  it('getUrl encodes path segments', () => {
    const bucket = new StorageBucket(httpClient, 'docs');
    const url = bucket.getUrl('folder/sub folder/file.txt');
    expect(url).toContain('sub%20folder');
    expect(url).toContain('file.txt');
  });

  it('getUrl with nested path', () => {
    const bucket = new StorageBucket(httpClient, 'images');
    const url = bucket.getUrl('users/user-1/avatar.jpg');
    expect(url).toContain('users');
    expect(url).toContain('user-1');
    expect(url).toContain('avatar.jpg');
  });
});

// ─── M. StorageClient — convenience methods ────────────────────────────────

describe('StorageClient — getUrl convenience', () => {
  const httpClient = new HttpClient({ baseUrl: 'http://localhost:8688', });

  it('getUrl shorthand works', () => {
    const storage = new StorageClient(httpClient);
    const url = storage.getUrl('avatars', 'pic.png');
    expect(url).toContain('avatars');
    expect(url).toContain('pic.png');
  });

  it('bucket() returns StorageBucket', () => {
    const storage = new StorageClient(httpClient);
    const bucket = storage.bucket('uploads');
    expect(bucket).toBeInstanceOf(StorageBucket);
  });
});

// ─── N. DocRef — type checks ────────────────────────────────────────────────

describe('DocRef — construction', () => {
  const httpClient = new HttpClient({ baseUrl: 'http://localhost:8688', });
  const docCore = new DefaultDbApi(new HttpClientAdapter(httpClient));

  it('DocRef instance created via TableRef.doc()', () => {
    const table = new TableRef(docCore, 'posts');
    const doc = table.doc('doc-1');
    expect(doc).toBeInstanceOf(DocRef);
  });

  it('DocRef.get is a function', () => {
    const table = new TableRef(docCore, 'posts');
    const doc = table.doc('doc-1');
    expect(typeof doc.get).toBe('function');
  });

  it('DocRef.update is a function', () => {
    const table = new TableRef(docCore, 'posts');
    const doc = table.doc('doc-1');
    expect(typeof doc.update).toBe('function');
  });

  it('DocRef.delete is a function', () => {
    const table = new TableRef(docCore, 'posts');
    const doc = table.doc('doc-1');
    expect(typeof doc.delete).toBe('function');
  });
});

describe('networkError', () => {
  it('creates FlareBaseError with status 0', () => {
    const err = networkError('connection refused');
    expect(err.status).toBe(0);
    expect(err.message).toContain('connection refused');
  });

  it('appends the original cause when it is not already present', () => {
    const err = networkError(
      'Could not reach server.',
      { cause: new Error('connect ETIMEDOUT') },
    );
    expect(err.message).toContain('Could not reach server.');
    expect(err.message).toContain('Cause: connect ETIMEDOUT');
  });
});
