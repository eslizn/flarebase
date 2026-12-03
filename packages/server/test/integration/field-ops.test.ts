/** Field operation behavior through the primary D1 HTTP API. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
// ─── 2. HTTP 통합 — PATCH field ops via API ───────────────────────────────────

const BASE = 'http://localhost';
const SERVICE_KEY = 'test-service-key-for-admin';
const COL_PREFIX = 'test-fops-' + crypto.randomUUID().slice(0, 8);

async function api(method: string, path: string, body?: unknown) {
  const url = `${BASE}${path}`;
  const res = await (globalThis as any).SELF.fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-FlareBase-Service-Key': SERVICE_KEY,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json() as any;
  return { status: res.status, data };
}

let postId: string;

beforeAll(async () => {
  const { data } = await api('POST', '/api/db/tables/posts', {
    title: 'Field Ops Test Post',
    views: 0,
    content: 'initial content',
  });
  postId = data.id;
});

afterAll(async () => {
  if (postId) await api('DELETE', `/api/db/tables/posts/${postId}`);
});

describe('1-07 field-ops — HTTP increment', () => {
  it('increment views +1', async () => {
    const { status, data } = await api('PATCH', `/api/db/tables/posts/${postId}`, {
      views: { $op: 'increment', value: 1 },
    });
    expect(status).toBe(200);
    expect(data.views).toBe(1);
  });

  it('increment views +5 → cumulative', async () => {
    const { data } = await api('PATCH', `/api/db/tables/posts/${postId}`, {
      views: { $op: 'increment', value: 5 },
    });
    expect(data.views).toBe(6);
  });

  it('increment views -2 → 4', async () => {
    const { data } = await api('PATCH', `/api/db/tables/posts/${postId}`, {
      views: { $op: 'increment', value: -2 },
    });
    expect(data.views).toBe(4);
  });
});

describe('1-07 field-ops — HTTP deleteField', () => {
  it('deleteField content → null', async () => {
    const { status, data } = await api('PATCH', `/api/db/tables/posts/${postId}`, {
      content: { $op: 'deleteField' },
    });
    expect(status).toBe(200);
    expect(data.content === null || data.content === undefined).toBe(true);
  });
});

describe('1-07 field-ops — HTTP 오류 케이스', () => {
  it('잘못된 $op 값 → 400', async () => {
    const { status } = await api('PATCH', `/api/db/tables/posts/${postId}`, {
      views: { $op: 'unknown-op', value: 1 },
    });
    expect(status).toBe(400);
  });

  it('rejects an increment without a value and keeps the stored field unchanged', async () => {
    const path = `/api/db/tables/posts/${postId}`;
    const before = await api('GET', path);
    expect(before.status).toBe(200);
    const { status } = await api('PATCH', path, { views: { $op: 'increment' } });
    expect(status).toBe(400);
    const after = await api('GET', path);
    expect(after.status).toBe(200);
    expect(after.data.views).toEqual(before.data.views);
  });
});

// ─── 4. HTTP 통합 확장 — increment 누적, 경계 케이스 ─────────────────────────

describe('1-07 field-ops — HTTP increment 확장', () => {
  let fopsPostId: string;

  beforeAll(async () => {
    const { data } = await api('POST', '/api/db/tables/posts', {
      title: 'Field Ops Extended Test',
      views: 10,
      content: 'ext test content',
    });
    fopsPostId = data.id;
  });

  afterAll(async () => {
    if (fopsPostId) await api('DELETE', `/api/db/tables/posts/${fopsPostId}`);
  });

  it('increment +0 → 값 유지', async () => {
    const { data } = await api('PATCH', `/api/db/tables/posts/${fopsPostId}`, {
      views: { $op: 'increment', value: 0 },
    });
    expect(data.views).toBe(10);
  });

  it('increment +0.5 → 소수 누적', async () => {
    const { data } = await api('PATCH', `/api/db/tables/posts/${fopsPostId}`, {
      views: { $op: 'increment', value: 0.5 },
    });
    expect(data.views).toBe(10.5);
  });

  it('increment -10.5 → 0', async () => {
    const { data } = await api('PATCH', `/api/db/tables/posts/${fopsPostId}`, {
      views: { $op: 'increment', value: -10.5 },
    });
    expect(data.views).toBe(0);
  });

  it('increment 누적 후 일반 SET과 혼합', async () => {
    const { status, data } = await api('PATCH', `/api/db/tables/posts/${fopsPostId}`, {
      title: 'Mixed Update',
      views: { $op: 'increment', value: 5 },
    });
    expect(status).toBe(200);
    expect(data.title).toBe('Mixed Update');
    expect(data.views).toBe(5);
  });
});

// ─── 5. HTTP deleteField 확장 ─────────────────────────────────────────────

describe('1-07 field-ops — HTTP deleteField 확장', () => {
  let delPostId: string;

  beforeAll(async () => {
    const { data } = await api('POST', '/api/db/tables/posts', {
      title: 'DeleteField Extended',
      content: 'will be deleted',
      extra: 'will also be deleted',
    });
    delPostId = data.id;
  });

  afterAll(async () => {
    if (delPostId) await api('DELETE', `/api/db/tables/posts/${delPostId}`);
  });

  it('deleteField extra → null', async () => {
    const { status, data } = await api('PATCH', `/api/db/tables/posts/${delPostId}`, {
      extra: { $op: 'deleteField' },
    });
    expect(status).toBe(200);
    expect(data.extra === null || data.extra === undefined).toBe(true);
  });

  it('deleteField 후 GET으로 null 확인', async () => {
    const { data } = await api('GET', `/api/db/tables/posts/${delPostId}`);
    expect(data.extra === null || data.extra === undefined).toBe(true);
  });

  it('deleteField + increment 동시 → 200', async () => {
    const { status } = await api('PATCH', `/api/db/tables/posts/${delPostId}`, {
      content: { $op: 'deleteField' },
      views: { $op: 'increment', value: 1 },
    });
    expect(status).toBe(200);
  });
});
