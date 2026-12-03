import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';

it('observes the bound-parameter limit on each local D1 statement', async () => {
  const db = env.DB as D1Database;
  function countValues(size: number) {
    const placeholders = Array.from({ length: size }, () => '(?)').join(', ');
    const values = Array.from({ length: size }, () => 1);
    return db.prepare(`SELECT COUNT(column1) AS value FROM (VALUES ${placeholders})`).bind(...values).first('value');
  }
  await expect(countValues(100)).resolves.toBe(100);
  await expect(countValues(101)).rejects.toThrow(/too many SQL variables/);
});

it('commits a mixed D1 batch and rolls all writes back on a late error or a stale pre-read', async () => {
  const db = env.DB as D1Database;
  await db.batch([
    db.prepare('CREATE TABLE lean_boundary_rows (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, text TEXT UNIQUE NOT NULL)'),
    db.prepare('CREATE TABLE lean_boundary_guard (assertion INTEGER NOT NULL)'),
    db.prepare(`
      WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id < 250)
      INSERT INTO lean_boundary_rows SELECT id, 'original', 'text-' || id FROM seq
    `),
  ]);
  const insert = db.prepare("INSERT INTO lean_boundary_rows VALUES (?, 'added', ?)");
  const update = db.prepare('UPDATE lean_boundary_rows SET owner = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM lean_boundary_rows WHERE id = ?');
  const ownerOf = (id: number) => db.prepare('SELECT owner FROM lean_boundary_rows WHERE id = ?').bind(id).first('owner');

  const operations = Array.from({ length: 500 }, (_, i) => {
    if (i < 250) return insert.bind(i + 251, `text-${i + 251}`);
    const id = i - 249;
    return id % 2 === 1 ? update.bind('updated', id) : remove.bind(id);
  });
  expect(await db.batch(operations)).toHaveLength(500);
  await expect(db.prepare('SELECT COUNT(*) AS total FROM lean_boundary_rows').first('total')).resolves.toBe(375);
  await expect(ownerOf(1)).resolves.toBe('updated');
  await expect(ownerOf(2)).resolves.toBeNull();

  await expect(db.batch([
    insert.bind(501, 'rollback row'),
    update.bind('rollback owner', 1),
    remove.bind(251),
    insert.bind(502, 'text-252'),
  ])).rejects.toThrow(/UNIQUE constraint/);
  await expect(ownerOf(501)).resolves.toBeNull();
  await expect(ownerOf(1)).resolves.toBe('updated');
  await expect(ownerOf(251)).resolves.toBe('added');

  const approvedOwner = await ownerOf(1);
  await update.bind('concurrent owner', 1).run();
  const guard = db.prepare(`
    INSERT INTO lean_boundary_guard SELECT NULL
    WHERE NOT EXISTS (SELECT 1 FROM lean_boundary_rows WHERE id = ? AND owner IS ?)
  `).bind(1, approvedOwner);
  await expect(db.batch([
    insert.bind(501, 'guarded rollback'),
    guard,
    remove.bind(1),
  ])).rejects.toThrow(/NOT NULL constraint/);
  await expect(ownerOf(501)).resolves.toBeNull();
  await expect(ownerOf(1)).resolves.toBe('concurrent owner');
});
