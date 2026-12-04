/**
 * Tests for schema-check.ts — Schema Destructive Change Detection.
 *
 * 실행: cd packages/cli && TMPDIR=/tmp npx vitest run test/schema-check.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, existsSync, symlinkSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildSnapshot,
  loadSnapshot,
  saveSnapshot,
  getSnapshotPath,
  detectDestructiveChanges,
  filterAutoPassChanges,
  handleDestructiveChanges,
} from '../src/lib/schema-check.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-schema-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const title = { type: 'string' } as const;
const views = { type: 'number' } as const;
const version = (n: number) => [{ version: n }];

describe('primary table snapshot', () => {
  it('builds one flat catalog including fixed system fields', () => {
    const snapshot = buildSnapshot({
      posts: { schema: { title, views } },
      documents: { schema: { content: { type: 'text' } } },
    });
    expect(snapshot).toEqual({
      version: 3,
      tables: {
        posts: { latestMigrationVersion: 0, schema: {
          id: { type: 'string', primaryKey: true },
          createdAt: { type: 'datetime' }, updatedAt: { type: 'datetime' },
          title, views,
        } },
        documents: { latestMigrationVersion: 0, schema: {
          id: { type: 'string', primaryKey: true },
          createdAt: { type: 'datetime' }, updatedAt: { type: 'datetime' },
          content: { type: 'text' },
        } },
      },
    });
    expect(snapshot).not.toHaveProperty('databases');
  });

  it('omits disabled automatic and user fields', () => {
    const snapshot = buildSnapshot({ logs: { schema: { updatedAt: false, discard: false, message: { type: 'text' } } } });
    expect(snapshot.tables.logs.schema).toEqual({
      id: { type: 'string', primaryKey: true },
      createdAt: { type: 'datetime' },
      message: { type: 'text' },
    });
  });

  it('uses the latest configured migration regardless of list order', () => {
    const snapshot = buildSnapshot({ logs: { migrations: [{ version: 3 }, { version: 2 }] }, posts: {} });
    expect(snapshot.tables.logs.latestMigrationVersion).toBe(3);
    expect(snapshot.tables.posts.latestMigrationVersion).toBe(0);
    expect(Object.keys(snapshot.tables.posts.schema)).toHaveLength(3);
  });

  it('round trips a mixed lock and never treats a migration as a backend transfer', () => {
    const v3 = buildSnapshot({ posts: {} });
    const mixed = buildSnapshot({ posts: {}, jobs: { storage: 'do' } });
    expect(mixed).toMatchObject({ version: 4, tables: { posts: { storage: 'd1' }, jobs: { storage: 'do' } } });
    saveSnapshot(tmpDir, mixed);
    expect(loadSnapshot(tmpDir)).toEqual(mixed);
    expect(detectDestructiveChanges(v3, mixed)).toEqual([]);
    const moved = buildSnapshot({ posts: {}, jobs: { migrations: version(99) } });
    expect(filterAutoPassChanges(detectDestructiveChanges(mixed, moved), mixed, moved))
      .toEqual([expect.objectContaining({ type: 'storage_changed', table: 'jobs' })]);
    expect(detectDestructiveChanges(mixed, buildSnapshot({ posts: {}, renamed: { storage: 'do' } })))
      .toContainEqual(expect.objectContaining({ type: 'table_deleted', table: 'jobs' }));
  });

  it('preserves an empty primary catalog', () => {
    expect(buildSnapshot({})).toEqual({ version: 3, tables: {} });
  });
});

describe('schema lock I/O', () => {
  it('stores a version 3 lock with no staging files left behind', () => {
    const snap = buildSnapshot({ posts: { schema: { title } } });
    const path = join(tmpDir, 'flarebase-schema.lock.json');
    expect(getSnapshotPath(tmpDir)).toBe(path);
    saveSnapshot(tmpDir, snap);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(snap);
    expect(loadSnapshot(tmpDir)).toEqual(snap);
    expect(readdirSync(tmpDir)).toEqual(['flarebase-schema.lock.json']);
  });

  it('returns null only for a missing lock', () => {
    expect(loadSnapshot(tmpDir)).toBeNull();
  });

  it.each([
    { version: 1, databases: { shared: { tables: {} } } },
    { version: 2, databases: { primary: { provider: 'd1', tables: {} } } },
    { version: 3, databases: {}, tables: {} },
  ])('refuses retired or mixed lock shapes without changing bytes (%j)', old => {
    const text = JSON.stringify(old);
    writeFileSync(getSnapshotPath(tmpDir), text);
    expect(() => loadSnapshot(tmpDir)).toThrow(/version 3 primary database snapshot/);
    expect(readFileSync(getSnapshotPath(tmpDir), 'utf8')).toBe(text);
  });

  it('rejects invalid JSON rather than mistaking it for a fresh deployment', () => {
    writeFileSync(getSnapshotPath(tmpDir), 'not JSON');
    expect(() => loadSnapshot(tmpDir)).toThrow(/cannot be read as JSON/);
    expect(readFileSync(getSnapshotPath(tmpDir), 'utf8')).toBe('not JSON');
  });

  it.each([
    { schema: null, latestMigrationVersion: 0 },
    { schema: {}, latestMigrationVersion: -1 },
    { schema: { id: { type: 'unknown' } }, latestMigrationVersion: 0 },
  ])('rejects invalid table metadata (%j)', posts => {
    const invalid = { version: 3, tables: { posts } };
    writeFileSync(getSnapshotPath(tmpDir), JSON.stringify(invalid));
    expect(() => loadSnapshot(tmpDir)).toThrow(/invalid table metadata/);
  });

  it.skipIf(process.platform === 'win32')('does not follow a redirected lock file', () => {
    const target = join(tmpDir, 'elsewhere');
    writeFileSync(target, '{"version":3,"tables":{}}');
    symlinkSync(target, getSnapshotPath(tmpDir));
    expect(() => loadSnapshot(tmpDir)).toThrow(/regular file/);
    expect(readFileSync(target, 'utf8')).toBe('{"version":3,"tables":{}}');
  });
});

describe('schema diff', () => {
  it('does not flag an identical catalog, new table, or new column', () => {
    const saved = buildSnapshot({ posts: { schema: { title } } });
    for (const next of [saved, buildSnapshot({ posts: { schema: { title, views } }, notes: {} })]) {
      expect(detectDestructiveChanges(saved, next)).toEqual([]);
    }
  });

  it('detects deleted columns, retyped columns and removed tables in one diff', () => {
    const saved = buildSnapshot({ posts: { schema: { title, views } }, notes: {} });
    const next = buildSnapshot({ posts: { schema: { title: views } } });
    expect(detectDestructiveChanges(saved, next)).toEqual([
      { type: 'column_type_changed', table: 'posts', column: 'title', detail: "Column 'posts.title' type: string → number" },
      { type: 'column_deleted', table: 'posts', column: 'views', detail: "Column 'posts.views' removed" },
      { type: 'table_deleted', table: 'notes', detail: "Table 'notes' removed" },
    ]);
  });

  it('reports every removed table when the new catalog is empty', () => {
    expect(detectDestructiveChanges(buildSnapshot({ posts: {}, notes: {} }), buildSnapshot({}))).toMatchObject([
      { table: 'posts', type: 'table_deleted' }, { table: 'notes', type: 'table_deleted' },
    ]);
  });

  it('treats a rename as removing the old column and adding a non-destructive new column', () => {
    const saved = buildSnapshot({ posts: { schema: { title } } });
    const next = buildSnapshot({ posts: { schema: { headline: title } } });
    expect(detectDestructiveChanges(saved, next)).toEqual([
      { type: 'column_deleted', table: 'posts', column: 'title', detail: "Column 'posts.title' removed" },
    ]);
  });

  it('compares saved tables and columns by own entries, not inherited properties', () => {
    const saved = buildSnapshot({ constructor: {}, posts: { schema: { constructor: title } } });
    const next = buildSnapshot({ posts: {} });
    expect(detectDestructiveChanges(saved, next)).toMatchObject([
      { table: 'constructor', type: 'table_deleted' },
      { table: 'posts', column: 'constructor', type: 'column_deleted' },
    ]);
  });

  it('detects a change after a lock roundtrip', () => {
    saveSnapshot(tmpDir, buildSnapshot({ posts: { schema: { title, views } }, notes: {} }));
    const saved = loadSnapshot(tmpDir)!;
    expect(detectDestructiveChanges(saved, buildSnapshot({ posts: { schema: { title, views } }, notes: {} }))).toEqual([]);
    expect(detectDestructiveChanges(saved, buildSnapshot({ posts: { schema: { title } }, notes: {} }))).toMatchObject([
      { table: 'posts', column: 'views', type: 'column_deleted' },
    ]);
  });
});

describe('migration auto-pass', () => {
  it.each([
    [2, 1, []],
    [1, 2, [{ table: 'posts', column: 'views', type: 'column_deleted' }]],
    [1, 1, [{ table: 'posts', column: 'views', type: 'column_deleted' }]],
  ])('only a newer migration on the affected table can cover a schema change (%d,%d)', (postsVersion, notesVersion, expected) => {
    const saved = buildSnapshot({ posts: { schema: { views }, migrations: version(1) }, notes: { migrations: version(1) } });
    const next = buildSnapshot({ posts: { migrations: version(postsVersion) }, notes: { migrations: version(notesVersion) } });
    expect(filterAutoPassChanges(detectDestructiveChanges(saved, next), saved, next)).toMatchObject(expected);
  });

  it('does not auto-pass a deleted table', () => {
    const saved = buildSnapshot({ posts: { migrations: version(1) }, notes: {} });
    const next = buildSnapshot({ notes: { migrations: version(2) } });
    expect(filterAutoPassChanges(detectDestructiveChanges(saved, next), saved, next)).toMatchObject([
      { table: 'posts', type: 'table_deleted' },
    ]);
  });
});

describe('handleDestructiveChanges', () => {
  it('rejects unresolved migrations without offering a reset or an interactive bypass', () => {
    expect(() => handleDestructiveChanges([
      { table: 'posts', column: 'old', type: 'column_deleted', detail: 'old column removed' },
    ])).toThrow(expect.objectContaining({
      payload: expect.objectContaining({
        status: 'error',
        code: 'destructive_schema_migration_required',
        field: 'ifDestructive',
        details: {
          changes: [{ table: 'posts', column: 'old', type: 'column_deleted', detail: 'old column removed' }],
          guidance: [{ table: 'posts', hint: expect.stringContaining('database.tables.posts.migrations') }],
        },
      }),
    }));
  });
});
