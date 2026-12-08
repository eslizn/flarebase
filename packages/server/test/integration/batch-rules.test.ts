/**
 * Primary table batches: explicit IDs fail atomically if a row is denied.
 * Filtered writes report only authorized rows, even when every match is denied.
 * Service Keys exercise the privileged path; retired namespace URLs stay absent.
 */
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const BASE = 'http://localhost';
const SK = 'test-service-key-for-admin';

async function skApi(method: string, path: string, body?: unknown) {
  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-FlareBase-Service-Key': SK,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function userApi(token: string, method: string, path: string, body?: unknown) {
  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function getToken(): Promise<{ token: string; userId: string }> {
  const email = `batch-rules-${crypto.randomUUID().slice(0, 8)}@test.com`;
  const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'BatchRules1234!' }),
  });
  const data = await res.json() as any;
  return { token: data.accessToken, userId: data.user?.id };
}

let token: string;
let userId: string;

const cleanup: Record<string, string[]> = {
  batch_rule_rows: [],
  secure_posts: [],
  denied_notes: [],
  tx_rule_rows: [],
};

function track(tablePath: string, id: string) {
  cleanup[tablePath.slice('/api/db/tables/'.length)].push(id);
}

beforeAll(async () => {
  const auth = await getToken();
  token = auth.token;
  userId = auth.userId;
  expect(typeof token).toBe('string');
});

afterAll(async () => {
  // Cleanup is not an API assertion. Remove just this suite's fixtures in one
  // D1 request per table; rows deleted by the tests themselves are harmless.
  const db = env.DB as D1Database;
  for (const [table, ids] of Object.entries(cleanup)) {
    if (!ids.length) continue;
    await db.prepare(`DELETE FROM "${table}" WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(ids)).run();
  }
});

/** Seed one 'open' and one 'locked' row via service key; returns their ids. */
async function seedPair(prefix: string, table = 'batch_rule_rows') {
  const tablePath = `/api/db/tables/${table}`;
  const open = await skApi('POST', tablePath, { title: `${prefix}-open`, status: 'open' });
  const locked = await skApi('POST', tablePath, { title: `${prefix}-locked`, status: 'locked' });
  expect(open.status).toBe(201);
  expect(locked.status).toBe(201);
  track(tablePath, open.data.id);
  track(tablePath, locked.data.id);
  return { tablePath, openId: open.data.id as string, lockedId: locked.data.id as string };
}

// Primary D1

describe('batch rules — D1 batch updates (per-row)', () => {
  it('denies the whole batch when the update rule blocks one row, applying nothing', async () => {
    const prefix = `d1-up-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, openId, lockedId } = await seedPair(prefix);

    const { status } = await userApi(token, 'POST', `${tablePath}/batch`, {
      updates: [
        { id: openId, data: { title: `${prefix}-changed-open` } },
        { id: lockedId, data: { title: `${prefix}-changed-locked` } },
      ],
    });
    expect(status).toBe(403);

    // All-or-nothing: even the allowed row must be untouched.
    const openRow = await skApi('GET', `${tablePath}/${openId}`);
    const lockedRow = await skApi('GET', `${tablePath}/${lockedId}`);
    expect(openRow.data.title).toBe(`${prefix}-open`);
    expect(lockedRow.data.title).toBe(`${prefix}-locked`);
  });

  it('allows a batch update when every row passes the rule', async () => {
    const prefix = `d1-up-ok-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, openId } = await seedPair(prefix);

    const { status, data } = await userApi(token, 'POST', `${tablePath}/batch`, {
      updates: [{ id: openId, data: { title: `${prefix}-updated` } }],
    });
    expect(status).toBe(200);
    expect(data.updated).toHaveLength(1);
    const row = await skApi('GET', `${tablePath}/${openId}`);
    expect(row.data.title).toBe(`${prefix}-updated`);
  });

  it('enforces owner-only update rules per row (secure_posts)', async () => {
    const tablePath = '/api/db/tables/secure_posts';
    const mine = await skApi('POST', tablePath, { title: 'mine', authorId: userId });
    const theirs = await skApi('POST', tablePath, { title: 'theirs', authorId: 'someone-else' });
    track(tablePath, mine.data.id);
    track(tablePath, theirs.data.id);

    const denied = await userApi(token, 'POST', `${tablePath}/batch`, {
      updates: [
        { id: mine.data.id, data: { title: 'mine-2' } },
        { id: theirs.data.id, data: { title: 'theirs-2' } },
      ],
    });
    expect(denied.status).toBe(403);

    const ownOnly = await userApi(token, 'POST', `${tablePath}/batch`, {
      updates: [{ id: mine.data.id, data: { title: 'mine-2' } }],
    });
    expect(ownOnly.status).toBe(200);
  });
});

describe('batch rules — D1 batch deletes (per-row)', () => {
  it('denies deletion of a locked row and leaves it in place', async () => {
    const prefix = `d1-del-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, openId, lockedId } = await seedPair(prefix);

    const { status } = await userApi(token, 'POST', `${tablePath}/batch`, {
      deletes: [openId, lockedId],
    });
    expect(status).toBe(403);

    // All-or-nothing: neither row was deleted.
    expect((await skApi('GET', `${tablePath}/${openId}`)).status).toBe(200);
    expect((await skApi('GET', `${tablePath}/${lockedId}`)).status).toBe(200);
  });

  it('allows deleting rows the rule permits', async () => {
    const prefix = `d1-del-ok-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, openId } = await seedPair(prefix);

    const { status } = await userApi(token, 'POST', `${tablePath}/batch`, {
      deletes: [openId],
    });
    expect(status).toBe(200);
    expect((await skApi('GET', `${tablePath}/${openId}`)).status).toBe(404);
  });

  it('rolls back inserts when a delete in the same batch is denied', async () => {
    const prefix = `d1-mixed-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, lockedId } = await seedPair(prefix);
    const countBefore = (await skApi('GET', `${tablePath}/count`)).data.total;

    const { status } = await userApi(token, 'POST', `${tablePath}/batch`, {
      inserts: [{ title: `${prefix}-should-roll-back` }],
      deletes: [lockedId],
    });
    expect(status).toBe(403);

    const countAfter = (await skApi('GET', `${tablePath}/count`)).data.total;
    expect(countAfter).toBe(countBefore);
  });
});

describe('batch rules — D1 batch-by-filter', () => {
  it('filters matched rows per-row: locked rows survive, open rows update', async () => {
    const prefix = `d1-bbf-${crypto.randomUUID().slice(0, 8)}`;
    const tablePath = '/api/db/tables/batch_rule_rows';
    // Two rows sharing a title so one filter matches both.
    const open = await skApi('POST', tablePath, { title: prefix, status: 'open' });
    const locked = await skApi('POST', tablePath, { title: prefix, status: 'locked' });
    track(tablePath, open.data.id);
    track(tablePath, locked.data.id);

    const { status, data } = await userApi(token, 'POST', `${tablePath}/batch-by-filter`, {
      action: 'update',
      filter: [['title', '==', prefix]],
      update: { title: `${prefix}-renamed` },
    });
    expect(status).toBe(200);
    expect(data).toEqual({ processed: 1, succeeded: 1 });

    expect((await skApi('GET', `${tablePath}/${open.data.id}`)).data.title).toBe(`${prefix}-renamed`);
    expect((await skApi('GET', `${tablePath}/${locked.data.id}`)).data.title).toBe(prefix);
  });

  it('does not distinguish all-blocked rows from no matches', async () => {
    const prefix = `d1-bbf-all-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, lockedId } = await seedPair(prefix);

    const denied = await userApi(token, 'POST', `${tablePath}/batch-by-filter`, {
      action: 'delete',
      filter: [['title', '==', `${prefix}-locked`]],
    });
    const noMatch = await userApi(token, 'POST', `${tablePath}/batch-by-filter`, {
      action: 'delete',
      filter: [['title', '==', `${prefix}-missing`]],
    });
    expect(denied).toEqual({ status: 200, data: { processed: 0, succeeded: 0 } });
    expect(noMatch).toEqual(denied);
    expect((await skApi('GET', `${tablePath}/${lockedId}`)).status).toBe(200);
  });

  it('does not disclose matches when table rules deny every write', async () => {
    const tablePath = '/api/db/tables/denied_notes';
    const note = await skApi('POST', tablePath, { title: 'bbf-denied' });
    track(tablePath, note.data.id);

    const update = await userApi(token, 'POST', `${tablePath}/batch-by-filter`, {
      action: 'update',
      filter: [['title', '==', 'bbf-denied']],
      update: { content: 'nope' },
    });
    expect(update).toEqual({ status: 200, data: { processed: 0, succeeded: 0 } });

    const del = await userApi(token, 'POST', `${tablePath}/batch-by-filter`, {
      action: 'delete',
      filter: [['title', '==', 'bbf-denied']],
    });
    expect(del).toEqual(update);
    expect(await skApi('GET', `${tablePath}/${note.data.id}`)).toMatchObject({ status: 200, data: { title: 'bbf-denied', content: null } });
  });
});

describe('batch rules — D1 service-key bypass', () => {
  it('service key updates and deletes locked rows via /batch', async () => {
    const prefix = `d1-sk-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, lockedId } = await seedPair(prefix);

    const update = await skApi('POST', `${tablePath}/batch`, {
      updates: [{ id: lockedId, data: { title: `${prefix}-sk-updated` } }],
    });
    expect(update.status).toBe(200);
    expect((await skApi('GET', `${tablePath}/${lockedId}`)).data.title).toBe(`${prefix}-sk-updated`);

    const del = await skApi('POST', `${tablePath}/batch`, { deletes: [lockedId] });
    expect(del.status).toBe(200);
    expect((await skApi('GET', `${tablePath}/${lockedId}`)).status).toBe(404);
  });

  it('service key bypasses batch-by-filter rules on locked rows', async () => {
    const prefix = `d1-sk-bbf-${crypto.randomUUID().slice(0, 8)}`;
    const { tablePath, lockedId } = await seedPair(prefix);

    const { status, data } = await skApi('POST', `${tablePath}/batch-by-filter`, {
      action: 'update',
      filter: [['title', '==', `${prefix}-locked`]],
      update: { title: `${prefix}-sk-bbf` },
    });
    expect(status).toBe(200);
    expect(data.succeeded).toBe(1);
    expect((await skApi('GET', `${tablePath}/${lockedId}`)).data.title).toBe(`${prefix}-sk-bbf`);
  });
});

describe('batch rules — retired namespace', () => {
  it.each(['update', 'delete', 'mixed', 'by-filter', 'service-key'] as const)(
    'rejects legacy %s without writing to the matching primary table',
    async (operation) => {
      const prefix = `retired-${crypto.randomUUID()}`;
      const { tablePath, openId, lockedId } = await seedPair(prefix, 'tx_rule_rows');
      const legacy = '/api/db/txdo/tables/tx_rule_rows';
      const update = { updates: [{ id: openId, data: { title: 'not-written' } }] };
      const insertId = `legacy-${crypto.randomUUID()}`;
      const deletes = { deletes: [openId, lockedId] };
      const result = operation === 'service-key'
        ? await skApi('POST', `${legacy}/batch`, update)
        : operation === 'by-filter'
          ? await userApi(token, 'POST', `${legacy}/batch-by-filter`, {
            action: 'delete', filter: [['title', '==', `${prefix}-open`]],
          })
          : await userApi(token, 'POST', `${legacy}/batch`, operation === 'update'
            ? update : operation === 'delete' ? deletes
              : { ...deletes, inserts: [{ id: insertId, title: 'not-inserted' }] });
      expect(result.status).toBe(404);
      expect(await skApi('GET', `${tablePath}/${openId}`)).toMatchObject({ status: 200, data: { title: `${prefix}-open` } });
      expect(await skApi('GET', `${tablePath}/${lockedId}`)).toMatchObject({ status: 200, data: { title: `${prefix}-locked` } });
      expect((await skApi('GET', `${tablePath}/${insertId}`)).status).toBe(404);
    },
  );
});
