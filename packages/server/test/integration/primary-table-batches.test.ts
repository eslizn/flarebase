import { env, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';

const base = 'http://localhost/api/db/tables/primary_batch_notes';
const db = () => env.DB as D1Database;
const match = (group: string) => [['bucket', '==', group]];

function configure() {
  const previous = parseConfig();
  _resetD1SchemaCache();
  setConfig({
    serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
    database: { tables: { primary_batch_notes: {
      schema: {
        label: { type: 'string', required: true, unique: true },
        bucket: { type: 'string' },
        allowed: { type: 'boolean' },
        touches: { type: 'number' },
      },
      access: {
        insert: true, read: true,
        update: (_auth, row) => row.allowed === true,
        delete: (_auth, row) => row.allowed === true,
      },
      handlers: { hooks: {
        beforeUpdate: async (_auth, row) => {
          if (row.id === 'race-2') {
            await db().prepare('UPDATE primary_batch_notes SET allowed = 0 WHERE id = ?').bind(row.id).run();
          }
        },
        beforeInsert: (_auth, input) => {
          if (input.label === 'reserved-by-hook') return { id: 'search' };
        },
      } },
    } } },
  });
  return () => setConfig(previous);
}

function send(suffix: string, body: unknown, headers?: Record<string, string>) {
  return SELF.fetch(base + suffix, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function seed(bucket: string, prefix: string, size: number, allowed: boolean) {
  await db().prepare(`
    WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?1)
    INSERT INTO primary_batch_notes (id, label, bucket, allowed, touches)
    SELECT ?2 || printf('%03d', x), ?2 || printf('%03d', x), ?3, ?4, 0 FROM seq
  `).bind(size, prefix, bucket, Number(allowed)).run();
}

async function count(bucket: string, touches?: number) {
  let stmt = db().prepare('SELECT count(*) AS n FROM primary_batch_notes WHERE bucket = ?');
  if (touches !== undefined) {
    stmt = db().prepare('SELECT count(*) AS n FROM primary_batch_notes WHERE bucket = ? AND touches = ?');
  }
  return stmt.bind(bucket, ...(touches === undefined ? [] : [touches])).first('n');
}

it('commits a 100-operation mixed batch but rejects overflow and rolls back on late constraint failure', async () => {
  const restore = configure();
  try {
    expect((await SELF.fetch(base + '/count')).status).toBe(200);
    await seed('mixed', 'mix-update-', 33, true);
    await seed('mixed', 'mix-delete-', 34, true);
    const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + String(i + 1).padStart(3, '0'));
    const inserts = ids('mix-insert-', 33).map(id => ({ id, label: id, bucket: 'mixed', touches: 0 }));
    const updates = ids('mix-update-', 33).map(id => ({ id, data: { touches: { $op: 'increment', value: 1 } } }));
    const deletes = ids('mix-delete-', 34);
    const overflow = await send('/batch', { inserts: [...inserts, { label: 'overflow' }], updates, deletes });
    expect(overflow.status).toBe(400);
    await expect(count('mixed')).resolves.toBe(67);

    const success = await send('/batch', { inserts, updates, deletes });
    expect(success.status).toBe(200);
    const result = await success.json<{ inserted: unknown[]; updated: unknown[]; deleted: number }>();
    expect(result.inserted).toHaveLength(33);
    expect(result.updated).toHaveLength(33);
    expect(result.updated[0]).toMatchObject({ id: updates[0].id, touches: 1 });
    expect(result.deleted).toBe(34);
    await expect(count('mixed')).resolves.toBe(66);
    await expect(count('mixed', 1)).resolves.toBe(33);

    const conflict = await send('/batch', {
      inserts: [{ label: 'must-rollback', bucket: 'mixed' }],
      updates: [
        { id: updates[0].id, data: { touches: 8 } },
        { id: updates[1].id, data: { label: inserts[0].label } },
      ],
    });
    expect(conflict.status).toBe(409);
    await expect(count('mixed')).resolves.toBe(66);
    await expect(count('mixed', 8)).resolves.toBe(0);
    expect((await send('/batch', {
      updates: [{ id: updates[0].id, data: {} }], deletes: [updates[0].id],
    })).status).toBe(400);
    const noOp = await send('/batch', { updates: [{ id: updates[0].id, data: {} }] });
    expect(noOp.status).toBe(200);
    await expect(noOp.json()).resolves.toMatchObject({ updated: [{ id: updates[0].id, touches: 1 }] });
    for (const reserved of ['count', 'search']) {
      const rejected = await send('/batch', {
        inserts: [
          { id: 'must-not-commit', label: 'must-not-commit', bucket: 'reserved-id' },
          { id: reserved, label: reserved, bucket: 'reserved-id' },
        ],
      });
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({ message: expect.stringContaining('reserved') });
    }
    await expect(count('reserved-id')).resolves.toBe(0);
    expect((await send('/batch', { inserts: [{ label: 'reserved-by-hook' }] })).status).toBe(400);
    expect((await send('/batch?instance=old', { inserts: [{ label: 'legacy-instance' }] })).status).toBe(400);
    expect((await send('/batch', { inserts: [] })).status).toBe(400);

    const tooBig = await send('/batch', { inserts: [{ label: 'large', bucket: 'x'.repeat(1024 * 1024) }] });
    expect(tooBig.status).toBe(413);
    expect((await SELF.fetch('http://localhost/api/db/tables/_flarebase_batch_guard/batch', {
      method: 'POST', body: '{"inserts":[{"label":"internal"}]}', headers: {
        'Content-Type': 'application/json', 'X-FlareBase-Service-Key': env.SERVICE_KEY as string,
      },
    })).status).toBe(404);
  } finally {
    restore();
  }
});

it('counts only authorized filtered writes and rejects overflow or a stale grant without partial effects', async () => {
  const restore = configure();
  try {
    expect((await SELF.fetch(base + '/count')).status).toBe(200);
    await seed('filtered', 'a-denied-', 140, false);
    await seed('filtered', 'z-allowed-', 3, true);
    await seed('denied-only', 'denied-only-', 17, false);
    const batch = (group: string) => send('/batch-by-filter', {
      action: 'update', filter: match(group), update: { touches: 9 },
    });
    const selected = await batch('filtered');
    expect(selected.status).toBe(200);
    await expect(selected.json()).resolves.toEqual({ processed: 3, succeeded: 3 });
    await expect(count('filtered', 9)).resolves.toBe(3);
    await expect(count('filtered', 0)).resolves.toBe(140);
    const skipped = await batch('denied-only');
    const empty = await batch('nonexistent');
    expect(skipped.status).toBe(200);
    expect(empty.status).toBe(200);
    expect(await skipped.json()).toEqual(await empty.json());
    expect((await send('/batch-by-filter', { action: 'delete', filter: match('filtered'), limit: 1 })).status).toBe(400);

    await seed('at-limit', 'max-', 100, true);
    const atLimit = await batch('at-limit');
    expect(atLimit.status).toBe(200);
    await expect(atLimit.json()).resolves.toEqual({ processed: 100, succeeded: 100 });
    await expect(count('at-limit', 9)).resolves.toBe(100);
    await seed('too-many', 'over-', 101, true);
    const tooMany = await batch('too-many');
    expect(tooMany.status).toBe(400);
    await expect(tooMany.json()).resolves.toMatchObject({ message: expect.stringContaining('Narrow the filters') });
    await expect(count('too-many', 0)).resolves.toBe(101);
    await expect(count('too-many', 9)).resolves.toBe(0);

    await seed('wide', 'wide-', 9, true);
    await db().prepare("UPDATE primary_batch_notes SET label = id || ? WHERE bucket = 'wide'")
      .bind('x'.repeat(1024 * 1024)).run();
    const wideBytes = await db().prepare("SELECT sum(length(label)) AS n FROM primary_batch_notes WHERE bucket = 'wide'").first<number>('n');
    expect(wideBytes).toBeGreaterThan(8 * 1024 * 1024);
    const tooWide = await batch('wide');
    expect(tooWide.status).toBe(400);
    await expect(tooWide.json()).resolves.toMatchObject({ message: expect.stringContaining('8 MiB') });
    await expect(count('wide', 0)).resolves.toBe(9);

    await db().prepare(`
      INSERT INTO primary_batch_notes (id, label, bucket, allowed, touches)
      VALUES ('race-1','race-1','race',1,0), ('race-2','race-2','race',1,0)
    `).run();
    const stale = await batch('race');
    expect(stale.status).toBe(409);
    await expect(count('race', 0)).resolves.toBe(2);
    await expect(count('race', 9)).resolves.toBe(0);
    const removed = await send('/batch-by-filter', { action: 'delete', filter: match('filtered') });
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toEqual({ processed: 3, succeeded: 3 });
    await expect(count('filtered')).resolves.toBe(140);
  } finally {
    restore();
  }
});
