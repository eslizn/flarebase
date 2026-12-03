// Primary D1 lifecycle and negative coverage for retired DO/backup paths.
import { describe, it, expect, beforeAll } from 'vitest';

const BASE = 'http://localhost';
const SK = 'test-service-key-for-admin';

async function api(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'X-FlareBase-Service-Key': SK };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

// ─── 1. 헬스 체크 ────────────────────────────────────────────────────────────

describe('primary D1 lifecycle — 헬스 체크', () => {
  it('GET /api/health → 200', async () => {
    const { status } = await api('GET', '/api/health');
    expect(status).toBe(200);
  });

  it('/api/health → { status: "ok" | "degraded", version: string }', async () => {
    const { data } = await api('GET', '/api/health');
    expect(['ok', 'degraded'].includes(data.status)).toBe(true);
    expect(typeof data.version).toBe('string');
  });
});

// ─── 2. schema initialization — 스키마 생성 ───────────────────────────────────────────

describe('primary D1 lifecycle — schema initialization', () => {
  it('serves the first request to a configured table', async () => {
    const { status } = await api('GET', '/api/db/tables/posts');
    expect(status).toBe(200);
  });

  it('serves consecutive requests after initialization', async () => {
    const r1 = await api('GET', '/api/db/tables/posts');
    const r2 = await api('GET', '/api/db/tables/posts');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });

  it('does not map the retired namespace to the primary table', async () => {
    const retired = await api('GET', '/api/db/shared/tables/posts');
    const primary = await api('GET', '/api/db/tables/posts');
    expect(retired.status).toBe(404);
    expect(primary.status).toBe(200);
  });

  it('serves the default and limited page from the initialized table', async () => {
    // Just verify GET returns consistently
    const r1 = await api('GET', '/api/db/tables/posts');
    const r2 = await api('GET', '/api/db/tables/posts?limit=1');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });
});

// ─── 3. DO CRUD 후 상태 유지 ─────────────────────────────────────────────────

describe('primary D1 lifecycle — CRUD 데이터 영속성', () => {
  let postId: string;

  beforeAll(async () => {
    const { status, data } = await api('POST', '/api/db/tables/posts', {
      title: 'Lifecycle Test Post',
    });
    expect(status).toBe(201);
    expect(data.id).toEqual(expect.any(String));
    postId = data.id;
  });

  it('생성 후 GET → 데이터 존재', async () => {
    const { status, data } = await api('GET', `/api/db/tables/posts/${postId}`);
    expect(status).toBe(200);
    expect(data.title).toBe('Lifecycle Test Post');
  });

  it('UPDATE 후 GET → 변경된 데이터', async () => {
    const update = await api('PATCH', `/api/db/tables/posts/${postId}`, { title: 'Updated Lifecycle' });
    expect(update.status).toBe(200);
    const { data } = await api('GET', `/api/db/tables/posts/${postId}`);
    expect(data.title).toBe('Updated Lifecycle');
  });

  it('DELETE 후 GET → 404', async () => {
    expect((await api('DELETE', `/api/db/tables/posts/${postId}`)).status).toBe(200);
    const { status } = await api('GET', `/api/db/tables/posts/${postId}`);
    expect(status).toBe(404);
  });
});

// ─── 4. 백업 dump ─────────────────────────────────────────────────────────────

describe('primary D1 lifecycle — 백업 dump', () => {
  it('retired backup is absent without credentials', async () => {
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/backup`);
    expect(res.status).toBe(404);
  });

  it('retired backup is absent with a Service Key', async () => {
    const { status } = await api('GET', '/api/backup');
    expect(status).toBe(404);
  });
});

// ─── 5. 미등록 경로/메서드 ───────────────────────────────────────────────────

describe('primary D1 lifecycle — 경로 검증', () => {
  it('/api/db/tables/없는테이블 → 404', async () => {
    const { status } = await api('GET', '/api/db/tables/not_a_real_table');
    expect(status).toBe(404);
  });

  it('/api/db/tables/없는/id → 404', async () => {
    const { status } = await api('GET', '/api/db/tables/nonexistent/some-id');
    expect(status).toBe(404);
  });

  it('/api/nonexistent → 404', async () => {
    const { status } = await api('GET', '/api/nonexistent-route');
    expect(status).toBe(404);
  });

  it('POST /api/db/tables/없는테이블 → 404', async () => {
    const { status } = await api('POST', '/api/db/tables/not_configured_table', { x: 1 });
    expect(status).toBe(404);
  });
});

// ─── 6. 동시성 ────────────────────────────────────────────────────────────────

describe('primary D1 lifecycle — 동시성', () => {
  it('동시 10개 요청 → 모두 200', async () => {
    const requests = Array.from({ length: 10 }, () =>
      api('GET', '/api/db/tables/posts?limit=1')
    );
    const results = await Promise.all(requests);
    for (const r of results) {
      expect(r.status).toBe(200);
    }
  });

  it('동시 CREATE 5개 → 모두 성공, ID 고유', async () => {
    const requests = Array.from({ length: 5 }, (_, i) =>
      api('POST', '/api/db/tables/posts', { title: `Concurrent ${i}` })
    );
    const results = await Promise.all(requests);
    const ids = results.map(r => r.data?.id).filter(Boolean);
    expect(ids.length).toBe(5);
    expect(new Set(ids).size).toBe(5); // 유일 ID

    // Cleanup
    for (const id of ids) {
      await api('DELETE', `/api/db/tables/posts/${id}`).catch(() => {});
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// NEW TESTS — appended below (33 tests)
// ═══════════════════════════════════════════════════════════════════════════════

// ─── 7. DO name rules ─────────────────────────────────────────────────────────

describe('primary D1 lifecycle — retired routes and persisted records', () => {
  it('rejects the retired DO namespace for a configured table', async () => {
    const { status } = await api('GET', '/api/db/txdo/tables/posts?limit=1');
    expect(status).toBe(404);
  });

  it('reads the same record from the primary table', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { status: s1, data: d1 } = await api('POST', '/api/db/tables/posts', { title: `DO-det-${prefix}` });
    expect(s1).toBe(201);
    const { status: s2, data: d2 } = await api('GET', `/api/db/tables/posts/${d1.id}`);
    expect(s2).toBe(200);
    expect(d2.title).toBe(`DO-det-${prefix}`);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${d1.id}`);
  });

  it('reads back the stored record ID', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: created } = await api('POST', '/api/db/tables/posts', { title: `same-do-${prefix}` });
    const { data: fetched } = await api('GET', `/api/db/tables/posts/${created.id}`);
    expect(fetched.id).toBe(created.id);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${created.id}`);
  });
});

// ─── 8. articles in the primary database ──────────────────────────────────────

describe('primary D1 lifecycle — articles collection', () => {
  it('articles → 생성 가능', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { status, data } = await api('POST', '/api/db/tables/articles', {
      title: `articles-${prefix}`,
    });
    expect(status).toBe(201);
    expect(data.title).toBe(`articles-${prefix}`);
    // Cleanup
    await api('DELETE', `/api/db/tables/articles/${data.id}`);
  });

  it('articles → 조회 가능', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: created } = await api('POST', '/api/db/tables/articles', {
      title: `articles-read-${prefix}`,
    });
    const { status, data } = await api('GET', `/api/db/tables/articles/${created.id}`);
    expect(status).toBe(200);
    expect(data.title).toBe(`articles-read-${prefix}`);
    // Cleanup
    await api('DELETE', `/api/db/tables/articles/${created.id}`);
  });

  it('articles → 목록 조회 가능', async () => {
    const { status, data } = await api('GET', '/api/db/tables/articles?limit=1');
    expect(status).toBe(200);
    expect(data.items).toBeDefined();
  });

  it('articles → UPDATE 가능', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: created } = await api('POST', '/api/db/tables/articles', {
      title: `articles-upd-${prefix}`,
    });
    const { status } = await api('PATCH', `/api/db/tables/articles/${created.id}`, {
      title: `articles-updated-${prefix}`,
    });
    expect(status).toBe(200);
    // Cleanup
    await api('DELETE', `/api/db/tables/articles/${created.id}`);
  });

  it('articles → DELETE 가능', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: created } = await api('POST', '/api/db/tables/articles', {
      title: `articles-del-${prefix}`,
    });
    const { status } = await api('DELETE', `/api/db/tables/articles/${created.id}`);
    expect([200, 204].includes(status)).toBe(true);
  });
});

// ─── 9. Retired internal health route ───────────────────────────────────────────────────────────

describe('primary D1 lifecycle — retired system namespace', () => {
  it('does not expose the retired namespace health route', async () => {
    expect((await api('GET', '/api/db/_system/health')).status).toBe(404);
    expect((await api('GET', '/api/health')).status).toBe(200);
  });
});

// ─── 10. 미등록 테이블 접근 ──────────────────────────────────────────────────

describe('primary D1 lifecycle — 미등록 테이블 접근', () => {
  it('config에 없는 테이블 POST → 404', async () => {
    const tableName = `auto_${crypto.randomUUID().slice(0, 8)}`;
    const { status } = await api('POST', `/api/db/tables/${tableName}`, { x: 1 });
    expect(status).toBe(404);
  });

  it('config에 없는 테이블 GET → 404', async () => {
    const tableName = `auto_${crypto.randomUUID().slice(0, 8)}`;
    const { status } = await api('GET', `/api/db/tables/${tableName}`);
    expect(status).toBe(404);
  });

  it('config에 없는 테이블 PATCH → 404', async () => {
    const tableName = `auto_${crypto.randomUUID().slice(0, 8)}`;
    const { status } = await api('PATCH', `/api/db/tables/${tableName}/some-id`, { x: 1 });
    expect(status).toBe(404);
  });

  it('config에 없는 테이블 DELETE → 404', async () => {
    const tableName = `auto_${crypto.randomUUID().slice(0, 8)}`;
    const { status } = await api('DELETE', `/api/db/tables/${tableName}/some-id`);
    expect(status).toBe(404);
  });
});

// ─── 11. UUID v7 — 생성된 ID 검증 ───────────────────────────────────────────

describe('primary D1 lifecycle — UUID v7 ID 생성', () => {
  it('생성된 ID는 UUID 형식', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data } = await api('POST', '/api/db/tables/posts', { title: `uuid-${prefix}` });
    expect(data.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${data.id}`);
  });

  it('연속 생성된 ID는 시간순 정렬됨', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: d1 } = await api('POST', '/api/db/tables/posts', { title: `uuid-order-1-${prefix}` });
    const { data: d2 } = await api('POST', '/api/db/tables/posts', { title: `uuid-order-2-${prefix}` });
    // UUID v7 is time-ordered, so d1.id < d2.id lexicographically
    expect(d1.id < d2.id).toBe(true);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${d1.id}`);
    await api('DELETE', `/api/db/tables/posts/${d2.id}`);
  });
});

// ─── 12. auto-fields (createdAt, updatedAt) ─────────────────────────────────

describe('primary D1 lifecycle — auto-fields', () => {
  it('생성 시 createdAt 자동 설정', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data } = await api('POST', '/api/db/tables/posts', { title: `auto-ca-${prefix}` });
    expect(data.createdAt).toBeDefined();
    expect(typeof data.createdAt).toBe('string');
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${data.id}`);
  });

  it('생성 시 updatedAt 자동 설정', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data } = await api('POST', '/api/db/tables/posts', { title: `auto-ua-${prefix}` });
    expect(data.updatedAt).toBeDefined();
    expect(typeof data.updatedAt).toBe('string');
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${data.id}`);
  });

  it('UPDATE 후 updatedAt 갱신됨', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: created } = await api('POST', '/api/db/tables/posts', { title: `auto-upd-${prefix}` });
    // Small delay to ensure timestamp difference
    await new Promise(r => setTimeout(r, 10));
    await api('PATCH', `/api/db/tables/posts/${created.id}`, { title: `auto-upd2-${prefix}` });
    const { data: updated } = await api('GET', `/api/db/tables/posts/${created.id}`);
    expect(updated.updatedAt >= created.updatedAt).toBe(true);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${created.id}`);
  });

  it('createdAt은 UPDATE 후에도 불변', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data: created } = await api('POST', '/api/db/tables/posts', { title: `ca-immut-${prefix}` });
    await api('PATCH', `/api/db/tables/posts/${created.id}`, { title: `ca-immut2-${prefix}` });
    const { data: updated } = await api('GET', `/api/db/tables/posts/${created.id}`);
    expect(updated.createdAt).toBe(created.createdAt);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${created.id}`);
  });
});

// ─── 13. default 값 검증 ────────────────────────────────────────────────────

describe('primary D1 lifecycle — default 값', () => {
  it('views default 0 → 생성 시 0', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data } = await api('POST', '/api/db/tables/posts', { title: `def-views-${prefix}` });
    expect(data.views).toBe(0);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${data.id}`);
  });

  it('the boolean default is false in HTTP', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data } = await api('POST', '/api/db/tables/posts', { title: `def-pub-${prefix}` });
    expect(data.isPublished).toBe(false);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${data.id}`);
  });

  it('articles status default "draft" → 생성 시 "draft"', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { data } = await api('POST', '/api/db/tables/articles', { title: `def-status-${prefix}` });
    expect(data.status).toBe('draft');
    // Cleanup
    await api('DELETE', `/api/db/tables/articles/${data.id}`);
  });
});

// ─── 14. Service Key 바이패스 검증 ───────────────────────────────────────────

describe('primary D1 lifecycle — Service Key', () => {
  it('SK 있으면 규칙 바이패스 → categories 생성 가능', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const { status, data } = await api('POST', '/api/db/tables/categories', {
      name: `sk-bypass-${prefix}`,
    });
    expect(status).toBe(201);
    // Cleanup
    await api('DELETE', `/api/db/tables/categories/${data.id}`);
  });

  it('SK 없이 categories 생성 → auth 필요 (401)', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const res = await (globalThis as any).SELF.fetch(`${BASE}/api/db/tables/categories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `no-sk-${prefix}` }),
    });
    // categories.create: (auth) => auth !== null → without auth = 403 or 401
    expect([401, 403].includes(res.status)).toBe(true);
  });
});

// ─── 15. 멀티 테이블 동시 접근 ──────────────────────────────────────────────

describe('primary D1 lifecycle — 멀티 테이블 동시 접근', () => {
  it('posts + categories + articles 동시 GET → 모두 200', async () => {
    const [r1, r2, r3] = await Promise.all([
      api('GET', '/api/db/tables/posts?limit=1'),
      api('GET', '/api/db/tables/categories?limit=1'),
      api('GET', '/api/db/tables/articles?limit=1'),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
  });

  it('서로 다른 테이블 CREATE → 각자 독립 ID', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    const [rPost, rCat] = await Promise.all([
      api('POST', '/api/db/tables/posts', { title: `multi-p-${prefix}` }),
      api('POST', '/api/db/tables/categories', { name: `multi-c-${prefix}` }),
    ]);
    expect(rPost.status).toBe(201);
    expect(rCat.status).toBe(201);
    expect(rPost.data.id).not.toBe(rCat.data.id);
    // Cleanup
    await api('DELETE', `/api/db/tables/posts/${rPost.data.id}`);
    await api('DELETE', `/api/db/tables/categories/${rCat.data.id}`);
  });
});

// ─── 16. 존재하지 않는 레코드 ID ────────────────────────────────────────────

describe('primary D1 lifecycle — 존재하지 않는 레코드', () => {
  it('GET 존재하지 않는 ID → 404', async () => {
    const fakeId = crypto.randomUUID();
    const { status } = await api('GET', `/api/db/tables/posts/${fakeId}`);
    expect(status).toBe(404);
  });

  it('PATCH 존재하지 않는 ID → 404', async () => {
    const fakeId = crypto.randomUUID();
    const { status } = await api('PATCH', `/api/db/tables/posts/${fakeId}`, { title: 'nope' });
    expect(status).toBe(404);
  });

  it('DELETE 존재하지 않는 ID → 404', async () => {
    const fakeId = crypto.randomUUID();
    const { status } = await api('DELETE', `/api/db/tables/posts/${fakeId}`);
    expect(status).toBe(404);
  });
});

// ─── 17. 목록 조회 응답 포맷 ────────────────────────────────────────────────

describe('primary D1 lifecycle — 목록 조회 응답 포맷', () => {
  it('GET list → items 배열 존재', async () => {
    const { data } = await api('GET', '/api/db/tables/posts?limit=5');
    expect(Array.isArray(data.items)).toBe(true);
  });

  it('GET list returns an exact total only when requested', async () => {
    const { data } = await api('GET', '/api/db/tables/posts?limit=5');
    expect(data.total).toBeNull();
    const counted = await api('GET', '/api/db/tables/posts?limit=5&includeTotal=true');
    expect(counted.status).toBe(200);
    expect(Number.isInteger(counted.data.total)).toBe(true);
    expect(counted.data.total).toBeGreaterThanOrEqual(counted.data.items.length);
    expect(counted.data.items).toHaveLength(data.items.length);
  });

  it('GET list → page/perPage 필드 존재', async () => {
    const { data } = await api('GET', '/api/db/tables/posts?limit=5&page=1');
    expect(data.page).toBeDefined();
    expect(data.perPage).toBeDefined();
  });

  it('limit=1 → items 최대 1개', async () => {
    const prefix = crypto.randomUUID().slice(0, 8);
    await api('POST', '/api/db/tables/posts', { title: `limit-1a-${prefix}` });
    await api('POST', '/api/db/tables/posts', { title: `limit-1b-${prefix}` });
    const { data } = await api('GET', '/api/db/tables/posts?limit=1');
    expect(data.items.length).toBeLessThanOrEqual(1);
  });
});

// ─── 18. 에러 응답 포맷 (PocketBase style) ──────────────────────────────────

describe('primary D1 lifecycle — 에러 응답 포맷', () => {
  it('validation errors identify the invalid field', async () => {
    const { status, data } = await api('POST', '/api/db/tables/posts', {});
    expect(status).toBe(400);
    expect(data).toMatchObject({ code: 400, message: /Invalid 'title'.*required/i });
  });

  it('404 에러 → JSON 응답', async () => {
    const fakeId = crypto.randomUUID();
    const { data } = await api('GET', `/api/db/tables/posts/${fakeId}`);
    expect(data).toBeDefined();
  });
});
