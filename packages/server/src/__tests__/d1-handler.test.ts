/**
 * 서버 단위 테스트 — D1 Schema Init + Routing
 * d1-handler.test.ts
 *
 * 실행: cd packages/server && npx vitest run src/__tests__/d1-handler.test.ts
 *
 * 테스트 대상:
 *   A. ensureD1Schema — lazy schema initialization
 *   B. _resetD1SchemaCache — cache invalidation
 *   C. shouldRouteToD1 / getD1BindingName — routing (also in do-router.test.ts)
 *   D. D1 meta helpers (schemaHash, migration_version)
 *   E. D1 migration engine
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ensureD1Schema, _resetD1SchemaCache } from '../lib/cloudflare/database/d1-schema-init.js';
import { computeSchemaHashSync } from '../lib/cloudflare/database/schema.js';
import type { TableConfig } from '@flarebase/shared';

// ─── Mock D1 ─────────────────────────────────────────────────────────────────

interface MockCall {
  sql: string;
  bindings: unknown[];
  method: 'first' | 'all' | 'run';
}

interface MockIndexState {
  name: string;
  unique?: number;
  origin?: string;
  partial?: number;
  columns?: string[];
  sql?: string;
}

interface MockFkState {
  from: string;
  table: string;
  to?: string;
  on_update?: string;
  on_delete?: string;
  match?: string;
}

interface MockTableState {
  columns: string[];
  indexes?: MockIndexState[];
  foreignKeys?: MockFkState[];
}

function createMockD1(options: {
  firstResult?: unknown;
  allResult?: { results: unknown[] };
  /** Per-call sequential results for `.first()` */
  firstResults?: unknown[];
  /** Per-call sequential results for `.all()` */
  allResults?: Array<{ results: unknown[] }>;
  /** Initial `_meta` key/value pairs */
  meta?: Record<string, string>;
  /** Initial physical table definitions returned by catalog snapshot and PRAGMA queries */
  tables?: Record<string, MockTableState>;
  /** One-based write/DDL batch calls that should fail before publishing their statements. */
  batchFailures?: number[];
  /** Stored `schemaCatalog:v1` value; lookups never consume `firstResults`. */
  catalogFingerprint?: string | null;
  /** Make the catalog lookup throw, like a database without `_meta`. */
  catalogLookupError?: Error;
} = {}): D1Database & {
  _calls: MockCall[];
  _batchCalls: number;
  _batchStmts: string[][];
  _snapshotBatchCalls: number;
  _snapshotBatchStmts: string[][];
} {
  const calls: MockCall[] = [];
  let firstCallIdx = 0;
  let allCallIdx = 0;
  let batchCalls = 0;
  let snapshotBatchCalls = 0;
  const batchStmts: string[][] = [];
  const snapshotBatchStmts: string[][] = [];
  const hasMetaState = options.meta !== undefined;
  const metaState: Record<string, string> = { ...(options.meta ?? {}) };
  if (options.catalogFingerprint && metaState['schemaCatalog:v1'] === undefined) {
    metaState['schemaCatalog:v1'] = options.catalogFingerprint;
  }
  const hasTableState = options.tables !== undefined;
  const tableState: Record<string, MockTableState> = {};
  if (options.tables) {
    for (const [name, state] of Object.entries(options.tables)) {
      tableState[name] = {
        columns: [...state.columns],
        indexes: state.indexes?.map((idx) => ({
          ...idx,
          columns: idx.columns ? [...idx.columns] : undefined,
        })),
        foreignKeys: state.foreignKeys?.map((fk) => ({ ...fk })),
      };
    }
  }

  function resolveSnapshotRows(sql: string, bindings: unknown[]): unknown[] | null {
    if (sql === 'SELECT "key", "value" FROM "_meta"') {
      return Object.entries(metaState).map(([key, value]) => ({ key, value }));
    }
    const tableNames = bindings.map(String);
    if (sql.includes('pragma_table_info(t."name")')) {
      return tableNames.flatMap((tableName) =>
        (tableState[tableName]?.columns ?? []).map((name) => ({ tableName, name })),
      );
    }
    if (sql.includes('pragma_index_list(t."name")')) {
      return tableNames.flatMap((tableName) =>
        (tableState[tableName]?.indexes ?? []).flatMap((idx): Array<{
          tableName: string;
          indexName: string;
          unique: number;
          origin: string;
          partial: number;
          seqno: number | null;
          columnName: string | null;
        }> => {
          const cols = idx.columns ?? [];
          if (cols.length === 0) {
            return [{
              tableName,
              indexName: idx.name,
              unique: idx.unique ?? 0,
              origin: idx.origin ?? 'c',
              partial: idx.partial ?? 0,
              seqno: null,
              columnName: null,
            }];
          }
          return cols.map((columnName, seqno) => ({
            tableName,
            indexName: idx.name,
            unique: idx.unique ?? 0,
            origin: idx.origin ?? 'c',
            partial: idx.partial ?? 0,
            seqno,
            columnName,
          }));
        }),
      );
    }
    if (sql.includes('pragma_foreign_key_list(t."name")')) {
      return tableNames.flatMap((tableName) =>
        (tableState[tableName]?.foreignKeys ?? []).map((fk) => ({
          tableName,
          from: fk.from,
          table: fk.table,
          to: fk.to ?? 'id',
          on_update: fk.on_update ?? 'NO ACTION',
          on_delete: fk.on_delete ?? 'NO ACTION',
          match: fk.match ?? 'NONE',
        })),
      );
    }
    if (sql.includes('"sqlite_master"') && sql.includes('"tbl_name"')) {
      return tableNames.flatMap((tableName) =>
        (tableState[tableName]?.indexes ?? [])
          .filter((idx) => idx.sql)
          .map((idx) => ({ tableName, name: idx.name, sql: idx.sql })),
      );
    }
    return null;
  }

  function applyWriteMutation(sql: string, bindings: unknown[]): void {
    if (sql.includes('INSERT INTO "_meta"') && bindings.length >= 2) {
      metaState[String(bindings[0])] = String(bindings[1]);
      return;
    }
    const addCol = sql.match(/ALTER TABLE "([^"]+)" ADD COLUMN "([^"]+)"/i);
    if (addCol) {
      const [, tbl, col] = addCol;
      if (tbl && col && tableState[tbl] && !tableState[tbl].columns.includes(col)) {
        tableState[tbl].columns.push(col);
      }
      return;
    }
    const createIdx = sql.match(/CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?"([^"]+)" ON "([^"]+)"\s*\(([^)]+)\)/i);
    if (createIdx) {
      const [, uniqueKw, idxName, tbl, colsRaw] = createIdx;
      if (tbl && idxName && colsRaw && tableState[tbl]) {
        const columns = Array.from(colsRaw.matchAll(/"([^"]+)"/g), (m) => m[1]!);
        const indexes = tableState[tbl].indexes ?? (tableState[tbl].indexes = []);
        if (!indexes.some((i) => i.name === idxName)) {
          indexes.push({
            name: idxName,
            unique: uniqueKw ? 1 : 0,
            origin: 'c',
            partial: 0,
            columns,
            sql,
          });
        }
      }
      return;
    }
    const dropIdx = sql.match(/DROP INDEX (?:IF EXISTS )?"([^"]+)"/i);
    if (dropIdx) {
      const idxName = dropIdx[1];
      if (idxName) {
        for (const tbl of Object.values(tableState)) {
          if (tbl.indexes) {
            tbl.indexes = tbl.indexes.filter((i) => i.name !== idxName);
          }
        }
      }
    }
  }

  function isSnapshotBatch(stmts: any[]): boolean {
    return stmts.length > 0 && stmts.every((s: any) =>
      s._sql === 'SELECT "key", "value" FROM "_meta"' || s._sql.includes('"sqlite_master"'),
    );
  }

  function makeStmt(sql: string): any {
    const call: MockCall = { sql, bindings: [], method: 'run' };
    calls.push(call);

    const stmt = {
      _sql: sql,
      _call: call,
      bind: (...values: unknown[]) => {
        call.bindings = values;
        return stmt;
      },
      first: async () => {
        call.method = 'first';
        if (call.bindings[0] === 'schemaCatalog:v1') {
          if (options.catalogLookupError) throw options.catalogLookupError;
          return metaState['schemaCatalog:v1'] ? { value: metaState['schemaCatalog:v1'] } : null;
        }
        if ((hasMetaState || options.meta) && sql.includes('_meta') && call.bindings.length === 1) {
          const val = metaState[String(call.bindings[0])];
          return val !== undefined ? { value: val } : null;
        }
        if (options.firstResults && firstCallIdx < options.firstResults.length) {
          return options.firstResults[firstCallIdx++];
        }
        return options.firstResult ?? null;
      },
      all: async () => {
        call.method = 'all';
        if (hasTableState) {
          const tableInfoMatch = sql.match(/^PRAGMA table_info\("([^"]+)"\)/i);
          if (tableInfoMatch) {
            const cols = tableState[tableInfoMatch[1]!]?.columns ?? [];
            return { results: cols.map((name) => ({ name })) };
          }
          const indexListMatch = sql.match(/^PRAGMA index_list\("([^"]+)"\)/i);
          if (indexListMatch) {
            const idxs = tableState[indexListMatch[1]!]?.indexes ?? [];
            return {
              results: idxs.map((idx) => ({
                name: idx.name,
                unique: idx.unique ?? 0,
                origin: idx.origin ?? 'c',
                partial: idx.partial ?? 0,
              })),
            };
          }
          const indexInfoMatch = sql.match(/^PRAGMA index_info\("([^"]+)"\)/i);
          if (indexInfoMatch) {
            const idxName = indexInfoMatch[1]!;
            for (const tbl of Object.values(tableState)) {
              const found = tbl.indexes?.find((i) => i.name === idxName);
              if (found) {
                return { results: (found.columns ?? []).map((name, seqno) => ({ seqno, name })) };
              }
            }
            return { results: [] };
          }
          const fkMatch = sql.match(/^PRAGMA foreign_key_list\("([^"]+)"\)/i);
          if (fkMatch) {
            const fks = tableState[fkMatch[1]!]?.foreignKeys ?? [];
            return {
              results: fks.map((fk) => ({
                from: fk.from,
                table: fk.table,
                to: fk.to ?? 'id',
                on_update: fk.on_update ?? 'NO ACTION',
                on_delete: fk.on_delete ?? 'NO ACTION',
                match: fk.match ?? 'NONE',
              })),
            };
          }
          if (sql.includes('"sqlite_master"') && sql.includes('"type" = \'index\'')) {
            const tblName = String(call.bindings[0] ?? '');
            const idxs = (tableState[tblName]?.indexes ?? []).filter((i) => i.sql);
            return { results: idxs.map((i) => ({ name: i.name, sql: i.sql })) };
          }
        }
        if (options.allResults && allCallIdx < options.allResults.length) {
          return options.allResults[allCallIdx++];
        }
        return options.allResult ?? { results: [] };
      },
      run: async () => {
        call.method = 'run';
        applyWriteMutation(sql, call.bindings);
        return { success: true };
      },
    };
    return stmt;
  }

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: any[]) => {
      if (isSnapshotBatch(stmts)) {
        snapshotBatchCalls++;
        snapshotBatchStmts.push(stmts.map((s: any) => s._sql));
        return stmts.map((s: any) => {
          s._call.method = 'all';
          return {
            success: true,
            results: resolveSnapshotRows(s._sql, s._call.bindings) ?? [],
          };
        });
      }
      batchCalls++;
      batchStmts.push(stmts.map((s: any) => s._sql));
      if (options.batchFailures?.includes(batchCalls)) {
        throw new Error(`synthetic D1 batch failure ${batchCalls}`);
      }
      for (const s of stmts) {
        applyWriteMutation(s._sql, s._call.bindings);
      }
      return stmts.map(() => ({ success: true, results: [] }));
    },
    _calls: calls,
    _batchCalls: 0,
    _batchStmts: batchStmts,
    _snapshotBatchCalls: 0,
    _snapshotBatchStmts: snapshotBatchStmts,
  };

  Object.defineProperty(db, '_batchCalls', { get: () => batchCalls });
  Object.defineProperty(db, '_snapshotBatchCalls', { get: () => snapshotBatchCalls });

  return db as any;
}

// ─── A. ensureD1Schema ───────────────────────────────────────────────────────

describe('ensureD1Schema', () => {
  beforeEach(() => {
    _resetD1SchemaCache();
  });

  const simpleTables: Record<string, TableConfig> = {
    posts: {
      schema: {
        title: { type: 'string' },
        content: { type: 'text' },
      },
    },
  };

  it('creates _meta table on first call', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);

    // First call should be _meta DDL
    const metaCall = db._calls.find(c => c.sql.includes('_meta'));
    expect(metaCall).toBeDefined();
  });

  it('enables foreign keys via PRAGMA', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);

    const pragmaCall = db._calls.find(c => c.sql.includes('PRAGMA foreign_keys'));
    expect(pragmaCall).toBeDefined();
  });

  it('checks schema hash for each table', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);

    const metaSnapshotRead = db._calls.find(c =>
      c.sql === 'SELECT "key", "value" FROM "_meta"' && c.method === 'all',
    );
    const hashWrite = db._calls.find(c =>
      c.sql.includes('INSERT INTO "_meta"') && c.bindings[0] === 'schemaHash:posts',
    );
    expect(metaSnapshotRead).toBeDefined();
    expect(hashWrite).toBeDefined();
  });

  it('creates table DDL when no stored hash exists', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);

    // Should batch table creation DDLs
    expect(db._batchCalls).toBeGreaterThan(0);
  });

  it('stores schema hash after table creation', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);

    // Should INSERT INTO _meta with schemaHash:posts
    const hashStore = db._calls.find(c =>
      c.sql.includes('INSERT INTO "_meta"') && c.bindings[0] === 'schemaHash:posts',
    );
    expect(hashStore).toBeDefined();
    // Hash value should be a non-empty string
    expect(hashStore!.bindings[1]).toBeTruthy();
  });

  it('skips re-init on second call (memory cache)', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);
    const callCount = db._calls.length;

    // Second call should be no-op
    await ensureD1Schema(db, simpleTables);
    expect(db._calls.length).toBe(callCount); // no new calls
  });

  it('initializes independent bindings without sharing a cache entry', async () => {
    const db = createMockD1();
    const other = createMockD1();
    await ensureD1Schema(db, simpleTables);
    await ensureD1Schema(other, simpleTables);
    expect(db._calls).toEqual(other._calls);
    expect(other._calls.length).toBeGreaterThan(0);
  });

  it('never shares an in-flight initialization across concurrent callers', async () => {
    const db = createMockD1();
    const first = ensureD1Schema(db, simpleTables);
    const second = ensureD1Schema(db, simpleTables);
    // A shared pending Promise would carry one Worker request's D1 I/O into another.
    expect(first).not.toBe(second);
    await Promise.all([first, second]);
    await ensureD1Schema(db, simpleTables);
    const callCount = db._calls.length;
    await ensureD1Schema(db, simpleTables);
    expect(db._calls).toHaveLength(callCount);
  });

  it('stores the catalog fingerprint only after every table is reconciled', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);
    const writes = db._calls.filter(call =>
      call.sql.includes('INSERT INTO "_meta"'));
    expect(writes.map(call => call.bindings[0])).toEqual(['schemaHash:posts', 'schemaCatalog:v1']);
    expect(writes[1]!.bindings[1]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not store or cache the catalog fingerprint when initialization fails', async () => {
    const db = createMockD1({ batchFailures: [1] });
    await expect(ensureD1Schema(db, simpleTables)).rejects.toThrow(/synthetic D1 batch failure 1/);
    expect(db._calls.some(call => call.bindings[0] === 'schemaCatalog:v1' && call.sql.includes('INSERT'))).toBe(false);

    await expect(ensureD1Schema(db, simpleTables)).resolves.toBeUndefined();
    expect(db._calls.filter(call => call.sql.includes('INSERT INTO "_meta"') && call.bindings[0] === 'schemaCatalog:v1')).toHaveLength(1);
  });

  it('_resetD1SchemaCache clears the memory cache', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, simpleTables);
    const callCount = db._calls.length;

    _resetD1SchemaCache();
    await ensureD1Schema(db, simpleTables);
    // Should re-run init after cache clear
    expect(db._calls.length).toBeGreaterThan(callCount);
  });
});

// ─── B. ensureD1Schema — schema update (hash mismatch) ──────────────────────

describe('ensureD1Schema — schema update', () => {
  beforeEach(() => {
    _resetD1SchemaCache();
  });

  it('detects schema hash mismatch and inspects schema columns via catalog snapshot', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:posts': 'stale-hash' },
      tables: { posts: { columns: ['id', 'title'] } },
    });

    await ensureD1Schema(db, {
      posts: {
        schema: {
          title: { type: 'string' },
          content: { type: 'text' }, // new column
        },
      },
    });

    const pragmaInfo = db._calls.find(c => /pragma_table_info/i.test(c.sql));
    expect(pragmaInfo).toBeDefined();
    expect(db._batchStmts.flat().some(sql => sql.includes('ADD COLUMN "content"'))).toBe(true);
  });

  it('self-heals a missing unique index even when an older runtime stored the current hash', async () => {
    const tableConfig: TableConfig = {
      schema: { email: { type: 'string', unique: true } },
    };
    const db = createMockD1({
      meta: { 'schemaHash:contacts': computeSchemaHashSync(tableConfig) },
      tables: {
        contacts: { columns: ['id', 'createdAt', 'updatedAt', 'email'] },
      },
      firstResults: [null],
    });

    await ensureD1Schema(db, { contacts: tableConfig });

    expect(db._batchStmts.some((statements) => statements.includes(
      'CREATE UNIQUE INDEX "uidx_contacts_email" ON "contacts"("email");',
    ))).toBe(true);
  });

  it('self-heals a missing physical-reference index when the current hash is already stored', async () => {
    const tableConfig: TableConfig = {
      schema: { categoryId: { type: 'string', references: 'categories' } },
    };
    const db = createMockD1({
      meta: { 'schemaHash:posts': computeSchemaHashSync(tableConfig) },
      tables: {
        posts: {
          columns: ['id', 'createdAt', 'updatedAt', 'categoryId'],
          foreignKeys: [{
            from: 'categoryId',
            table: 'categories',
            to: 'id',
            on_update: 'NO ACTION',
            on_delete: 'SET NULL',
            match: 'NONE',
          }],
        },
      },
    });

    await ensureD1Schema(db, { posts: tableConfig });

    expect(db._batchStmts.flat().filter((sql) => sql ===
      'CREATE INDEX IF NOT EXISTS "idx_posts_categoryId" ON "posts"("categoryId");'
    )).toHaveLength(1);
  });

  it('adds unique fields with a separate index in the same transactional batch', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:notion_import_mappings': 'stale-hash' },
      tables: {
        notion_import_mappings: { columns: ['id', 'createdAt', 'updatedAt', 'pageId'] },
      },
    });

    await ensureD1Schema(db, {
      notion_import_mappings: {
        schema: {
          pageId: { type: 'string', required: true },
          mappingKey: { type: 'string', unique: true },
        },
      },
    });

    const migrationBatch = db._batchStmts.find((statements) =>
      statements.some((sql) => sql.includes('ADD COLUMN "mappingKey"')),
    );
    expect(migrationBatch).toBeDefined();

    const addColumnSQL = migrationBatch?.find((sql) => sql.includes('ADD COLUMN "mappingKey"'));
    expect(addColumnSQL).not.toMatch(/\b(?:UNIQUE|PRIMARY KEY|NOT NULL)\b/);
    expect(migrationBatch).toContain(
      'CREATE UNIQUE INDEX "uidx_notion_import_mappings_mappingKey" ON "notion_import_mappings"("mappingKey");',
    );
  });

  it('enables unique on an existing D1 column after a duplicate-free preflight', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:contacts': 'stale-hash' },
      tables: {
        contacts: { columns: ['id', 'createdAt', 'updatedAt', 'email'] },
      },
      firstResults: [null],
    });

    await ensureD1Schema(db, {
      contacts: {
        schema: { email: { type: 'string', unique: true } },
      },
    });

    expect(db._calls.some((call) =>
      call.sql.includes('GROUP BY "email"') && call.method === 'first'
    )).toBe(true);
    expect(db._batchStmts.some((statements) => statements.includes(
      'CREATE UNIQUE INDEX "uidx_contacts_email" ON "contacts"("email");',
    ))).toBe(true);
    expect(db._calls.some((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'schemaHash:contacts'
    )).toBe(true);
  });

  it('fails D1 unique enablement on duplicates without storing the new hash', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:contacts': 'stale-hash' },
      tables: {
        contacts: { columns: ['id', 'createdAt', 'updatedAt', 'email'] },
      },
      firstResults: [{ duplicate: 1 }],
    });

    await expect(ensureD1Schema(db, {
      contacts: {
        schema: { email: { type: 'string', unique: true } },
      },
    })).rejects.toThrow(
      "Cannot enable unique for field 'contacts.email': existing non-NULL values contain duplicates.",
    );

    expect(db._batchStmts.some((statements) =>
      statements.some((sql) => sql.includes('uidx_contacts_email'))
    )).toBe(false);
    expect(db._calls.some((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'schemaHash:contacts'
    )).toBe(false);
  });

  it('drops only the managed D1 field index when unique is disabled', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:contacts': 'stale-hash' },
      tables: {
        contacts: {
          columns: ['id', 'createdAt', 'updatedAt', 'email'],
          indexes: [{
            name: 'uidx_contacts_email',
            unique: 1,
            origin: 'c',
            partial: 0,
            columns: ['email'],
          }],
        },
      },
    });

    await ensureD1Schema(db, {
      contacts: {
        schema: { email: { type: 'string', unique: false } },
      },
    });

    expect(db._batchStmts.some((statements) => statements.includes(
      'DROP INDEX IF EXISTS "uidx_contacts_email";',
    ))).toBe(true);
  });

  it('fails D1 inline unique removal without storing the new hash', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:contacts': 'stale-hash' },
      tables: {
        contacts: {
          columns: ['id', 'createdAt', 'updatedAt', 'email'],
          indexes: [{
            name: 'sqlite_autoindex_contacts_2',
            unique: 1,
            origin: 'u',
            partial: 0,
            columns: ['email'],
          }],
        },
      },
    });

    await expect(ensureD1Schema(db, {
      contacts: {
        schema: { email: { type: 'string', unique: false } },
      },
    })).rejects.toThrow(/Apply an explicit table-rebuild migration/);

    expect(db._calls.some((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'schemaHash:contacts'
    )).toBe(false);
  });

  it('rebuilds removed D1 foreign keys and declared indexes in one bounded batch', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:notifications': 'stale-hash' },
      tables: {
        notifications: {
          columns: ['id', 'createdAt', 'updatedAt', 'workspaceId', 'pageId', 'message'],
          foreignKeys: [
            {
              from: 'pageId',
              table: 'pages',
              to: 'id',
              on_update: 'NO ACTION',
              on_delete: 'CASCADE',
              match: 'NONE',
            },
            {
              from: 'workspaceId',
              table: 'workspaces',
              to: 'id',
              on_update: 'NO ACTION',
              on_delete: 'CASCADE',
              match: 'NONE',
            },
          ],
        },
      },
    });

    await ensureD1Schema(db, {
      notifications: {
        schema: {
          workspaceId: {
            type: 'string',
            required: true,
            references: { table: 'workspaces', onDelete: 'CASCADE' },
          },
          pageId: { type: 'string' },
          message: { type: 'string', unique: true },
        },
        indexes: [{ fields: ['pageId'] }],
      },
    });

    const rebuildBatch = db._batchStmts.find((statements) =>
      statements.some((sql) => sql.startsWith('CREATE TABLE "__flarebase_rebuild_notifications"')),
    );
    expect(rebuildBatch).toBeDefined();
    expect(rebuildBatch).toEqual(expect.arrayContaining([
      expect.stringContaining('INSERT INTO "__flarebase_rebuild_notifications"'),
      'DROP TABLE "notifications";',
      'ALTER TABLE "__flarebase_rebuild_notifications" RENAME TO "notifications";',
      'CREATE INDEX IF NOT EXISTS "idx_notifications_pageId" ON "notifications"("pageId");',
      'CREATE INDEX IF NOT EXISTS "idx_notifications_workspaceId" ON "notifications"("workspaceId");',
    ]));
    expect(rebuildBatch?.filter((sql) => sql === 'DROP TABLE "notifications";'))
      .toHaveLength(1);
    expect(db._batchStmts.flat().filter((sql) =>
      sql === 'CREATE INDEX IF NOT EXISTS "idx_notifications_pageId" ON "notifications"("pageId");'
    )).toHaveLength(1);
  });

  it('keeps a failed D1 foreign-key rebuild retryable without advancing the schema hash', async () => {
    const db = createMockD1({
      meta: { 'schemaHash:notifications': 'stale-hash' },
      tables: {
        notifications: {
          columns: ['id', 'createdAt', 'updatedAt', 'workspaceId', 'pageId'],
          foreignKeys: [{
            from: 'pageId',
            table: 'pages',
            to: 'id',
            on_update: 'NO ACTION',
            on_delete: 'CASCADE',
            match: 'NONE',
          }],
        },
      },
      batchFailures: [1],
    });
    const tables = {
      notifications: {
        schema: {
          workspaceId: { type: 'string' as const },
          pageId: { type: 'string' as const },
        },
      },
    };

    await expect(ensureD1Schema(db, tables))
      .rejects.toThrow(/synthetic D1 batch failure 1/);
    expect(db._calls.some((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'schemaHash:notifications'
    )).toBe(false);

    await expect(ensureD1Schema(db, tables)).resolves.toBeUndefined();
    expect(db._batchCalls).toBe(2);
    expect(db._calls.filter((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'schemaHash:notifications'
    )).toHaveLength(1);
  });
});

// ─── C. ensureD1Schema — migrations ─────────────────────────────────────────

describe('ensureD1Schema — migrations', () => {
  beforeEach(() => {
    _resetD1SchemaCache();
  });

  it('sets initial migration version on fresh table', async () => {
    const db = createMockD1();

    await ensureD1Schema(db, {
      posts: {
        schema: { title: { type: 'string' } },
        migrations: [
          { version: 2, description: 'Add slug column', up: 'ALTER TABLE posts ADD COLUMN slug TEXT' },
          { version: 3, description: 'Add slug index', up: 'CREATE INDEX idx_slug ON posts(slug)' },
        ],
      },
    });

    // Should set migration_version:posts to 3 (max version)
    const versionSet = db._calls.find(c =>
      c.sql.includes('INSERT INTO "_meta"') && c.bindings[0] === 'migration_version:posts',
    );
    expect(versionSet).toBeDefined();
    expect(versionSet!.bindings[1]).toBe('3');
  });

  it('runs pending migrations when schema hash matches', async () => {
    const db2 = createMockD1();

    await ensureD1Schema(db2, {
      posts: {
        schema: { title: { type: 'string' } },
        migrations: [
          { version: 2, description: 'Add category column', up: 'ALTER TABLE posts ADD COLUMN category TEXT' },
        ],
      },
    });

    // Fresh table: sets migration_version to max (2), skips running them
    const versionSet = db2._calls.find(c =>
      c.bindings[0] === 'migration_version:posts',
    );
    expect(versionSet).toBeDefined();
    expect(versionSet!.bindings[1]).toBe('2');
  });

  it('runs a pending D1 duplicate repair before finalizing a new unique index', async () => {
    const db = createMockD1({
      meta: {
        'schemaHash:contacts': 'stale-hash',
        'migration_version:contacts': '1',
      },
      tables: {
        contacts: { columns: ['id', 'createdAt', 'updatedAt', 'email'] },
      },
      firstResults: [null],
    });

    await ensureD1Schema(db, {
      contacts: {
        schema: { email: { type: 'string', unique: true } },
        migrations: [{
          version: 2,
          description: 'Remove the older duplicate email row',
          up: `DELETE FROM contacts WHERE id = 'older'`,
        }],
      },
    });

    const migrationBatch = db._batchStmts.find((statements) =>
      statements.some((sql) => sql.includes("id = 'older'")),
    );
    expect(migrationBatch).toBeDefined();
    const migrationPosition = migrationBatch!.findIndex((sql) => sql.includes("id = 'older'"));
    const uniquePosition = migrationBatch!.findIndex((sql) =>
      sql.includes('CREATE UNIQUE INDEX "uidx_contacts_email"'),
    );
    expect(uniquePosition).toBeGreaterThan(migrationPosition);
    expect(migrationBatch!.filter((sql) => sql.includes('INSERT INTO "_meta"')))
      .toHaveLength(2);

    const versionWrite = db._calls.find((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'migration_version:contacts',
    );
    const hashWrite = db._calls.find((call) =>
      call.sql.includes('INSERT INTO "_meta"')
      && call.bindings[0] === 'schemaHash:contacts',
    );
    expect(versionWrite?.bindings[1]).toBe('2');
    expect(hashWrite?.bindings[1]).toBeTruthy();
  });

  it('makes a missing preparation column available before its D1 data migration', async () => {
    const db = createMockD1({
      meta: {
        'schemaHash:contacts': 'stale-hash',
        'migration_version:contacts': '1',
      },
      tables: {
        contacts: { columns: ['id', 'createdAt', 'updatedAt', 'email'] },
      },
      firstResults: [null],
    });

    await ensureD1Schema(db, {
      contacts: {
        schema: {
          email: { type: 'string' },
          normalizedEmail: { type: 'string', unique: true },
        },
        migrations: [{
          version: 2,
          description: 'Backfill normalized email values',
          up: 'UPDATE contacts SET normalizedEmail = lower(email)',
        }],
      },
    });

    const orderedSql = db._batchStmts.flat();
    const addColumnPosition = orderedSql.findIndex((sql) =>
      sql.includes('ADD COLUMN "normalizedEmail"'),
    );
    const migrationPosition = orderedSql.findIndex((sql) =>
      sql.includes('SET normalizedEmail = lower(email)'),
    );
    const uniquePosition = orderedSql.findIndex((sql) =>
      sql.includes('CREATE UNIQUE INDEX "uidx_contacts_normalizedEmail"'),
    );
    expect(addColumnPosition).toBeGreaterThanOrEqual(0);
    expect(migrationPosition).toBeGreaterThan(addColumnPosition);
    expect(uniquePosition).toBeGreaterThan(migrationPosition);
  });
});

// ─── D. Multiple tables in single namespace ─────────────────────────────────

describe('ensureD1Schema — multiple tables', () => {
  beforeEach(() => {
    _resetD1SchemaCache();
  });

  it('initializes all tables in the namespace', async () => {
    const db = createMockD1();

    await ensureD1Schema(db, {
      posts: { schema: { title: { type: 'string' } } },
      comments: { schema: { body: { type: 'text' } } },
    });

    // Should check hash for both tables
    const postHash = db._calls.find(c =>
      c.bindings.includes('schemaHash:posts'),
    );
    const commentHash = db._calls.find(c =>
      c.bindings.includes('schemaHash:comments'),
    );
    expect(postHash).toBeDefined();
    expect(commentHash).toBeDefined();
  });
});

// ─── E. ensureD1Schema — warm database fast path ────────────────────────────

describe('ensureD1Schema — catalog fingerprint fast path', () => {
  beforeEach(() => {
    _resetD1SchemaCache();
  });

  const catalog: Record<string, TableConfig> = {
    posts: { schema: { title: { type: 'string' } }, indexes: [{ fields: ['title'] }] },
    comments: { schema: { body: { type: 'text' } } },
  };

  async function storedFingerprint(tables: Record<string, TableConfig>): Promise<string> {
    const db = createMockD1();
    await ensureD1Schema(db, tables);
    const write = db._calls.find(call =>
      call.sql.includes('INSERT INTO "_meta"') && call.bindings[0] === 'schemaCatalog:v1');
    _resetD1SchemaCache();
    return String(write!.bindings[1]);
  }

  it('costs a single _meta read on a warm database cold start', async () => {
    const db = createMockD1({ catalogFingerprint: await storedFingerprint(catalog) });
    await ensureD1Schema(db, catalog);

    expect(db._calls).toHaveLength(1);
    expect(db._calls[0]).toMatchObject({ method: 'first', bindings: ['schemaCatalog:v1'] });
    expect(db._batchCalls).toBe(0);
  });

  it('ignores configured-table order and non-D1 tables in the fingerprint', async () => {
    const stored = await storedFingerprint(catalog);
    const reordered = {
      comments: catalog.comments!,
      actors: { storage: 'do' as const, schema: { x: { type: 'string' as const } } },
      posts: catalog.posts!,
    };
    const db = createMockD1({ catalogFingerprint: stored });
    await ensureD1Schema(db, reordered);
    expect(db._calls).toHaveLength(1);
  });

  it.each([
    ['schema', { ...catalog, posts: { ...catalog.posts!, schema: { title: { type: 'string' as const }, slug: { type: 'string' as const } } } }],
    ['indexes', { ...catalog, posts: { ...catalog.posts!, indexes: [{ fields: ['title'], unique: true }] } }],
    ['fts', { ...catalog, posts: { ...catalog.posts!, fts: ['title'] } }],
    ['migrations', { ...catalog, posts: { ...catalog.posts!, migrations: [{ version: 2, up: 'SELECT 1' }] } }],
    ['tables', { posts: catalog.posts! }],
  ])('reconciles again when the %s change', async (_label, changed) => {
    const db = createMockD1({ catalogFingerprint: await storedFingerprint(catalog) });
    await ensureD1Schema(db, changed as Record<string, TableConfig>);

    expect(db._calls.some(call => call.bindings.includes('schemaHash:posts'))).toBe(true);
    expect(db._calls.some(call => call.sql.includes('INSERT INTO "_meta"') && call.bindings[0] === 'schemaCatalog:v1')).toBe(true);
  });

  it('self-heals a database written by an older runtime without a catalog marker', async () => {
    const tableConfig: TableConfig = { schema: { email: { type: 'string', unique: true } } };
    const db = createMockD1({
      meta: { 'schemaHash:contacts': computeSchemaHashSync(tableConfig) },
      tables: {
        contacts: { columns: ['id', 'createdAt', 'updatedAt', 'email'] },
      },
      firstResults: [null],
    });

    await ensureD1Schema(db, { contacts: tableConfig });

    expect(db._batchStmts.some(statements => statements.includes(
      'CREATE UNIQUE INDEX "uidx_contacts_email" ON "contacts"("email");',
    ))).toBe(true);
    expect(db._calls.some(call => call.sql.includes('INSERT INTO "_meta"') && call.bindings[0] === 'schemaCatalog:v1')).toBe(true);
  });

  it('falls through to first-time creation when _meta does not exist yet', async () => {
    const db = createMockD1({ catalogLookupError: new Error('D1_ERROR: no such table: _meta') });
    await ensureD1Schema(db, catalog);
    expect(db._calls.some(call => call.sql.includes('CREATE TABLE IF NOT EXISTS _meta'))).toBe(true);
    expect(db._batchCalls).toBeGreaterThan(0);
  });

  it('reconciles 12 existing tables in one batched catalog snapshot without per-table PRAGMA queries', async () => {
    const multiTables: Record<string, TableConfig> = {};
    const mockMeta: Record<string, string> = {};
    const mockTables: Record<string, MockTableState> = {};
    for (let i = 0; i < 12; i++) {
      const name = `table_${i}`;
      const config: TableConfig = {
        schema: {
          slug: { type: 'string', unique: true },
          categoryId: { type: 'string', references: 'categories' },
          title: { type: 'string' },
        },
        indexes: [{ fields: ['title'] }],
      };
      multiTables[name] = config;
      mockMeta[`schemaHash:${name}`] = computeSchemaHashSync(config);
      mockTables[name] = {
        columns: ['id', 'createdAt', 'updatedAt', 'slug', 'categoryId', 'title'],
        indexes: [
          {
            name: `uidx_${name}_slug`,
            unique: 1,
            origin: 'c',
            partial: 0,
            columns: ['slug'],
            sql: `CREATE UNIQUE INDEX "uidx_${name}_slug" ON "${name}"("slug")`,
          },
          {
            name: `idx_${name}_categoryId`,
            unique: 0,
            origin: 'c',
            partial: 0,
            columns: ['categoryId'],
            sql: `CREATE INDEX "idx_${name}_categoryId" ON "${name}"("categoryId")`,
          },
          {
            name: `idx_${name}_title`,
            unique: 0,
            origin: 'c',
            partial: 0,
            columns: ['title'],
            sql: `CREATE INDEX "idx_${name}_title" ON "${name}"("title")`,
          },
        ],
        foreignKeys: [{ from: 'categoryId', table: 'categories', to: 'id', on_update: 'NO ACTION', on_delete: 'SET NULL', match: 'NONE' }],
      };
    }

    const db = createMockD1({ meta: mockMeta, tables: mockTables });
    await ensureD1Schema(db, multiTables);

    expect(db._snapshotBatchCalls).toBe(1);
    expect(db._batchCalls).toBe(0);
    expect(db._batchStmts).toEqual([]);
    const standalonePragmas = db._calls.filter(c =>
      /^PRAGMA (table_info|index_list|index_info|foreign_key_list)\b/i.test(c.sql),
    );
    expect(standalonePragmas).toHaveLength(0);
    expect(db._calls.filter(c =>
      c.sql.includes('INSERT INTO "_meta"') && c.bindings[0] === 'schemaCatalog:v1',
    )).toHaveLength(1);
  });

  it('chunks catalog snapshot inspection when reconciling more than 90 tables', async () => {
    const largeCatalog: Record<string, TableConfig> = {};
    const mockMeta: Record<string, string> = {};
    const mockTables: Record<string, MockTableState> = {};
    for (let i = 0; i < 95; i++) {
      const name = `t_${String(i).padStart(3, '0')}`;
      const config: TableConfig = { schema: { title: { type: 'string' } } };
      largeCatalog[name] = config;
      mockMeta[`schemaHash:${name}`] = computeSchemaHashSync(config);
      mockTables[name] = { columns: ['id', 'createdAt', 'updatedAt', 'title'] };
    }

    const db = createMockD1({ meta: mockMeta, tables: mockTables });
    await ensureD1Schema(db, largeCatalog);

    expect(db._snapshotBatchCalls).toBe(1);
    const colQueries = db._calls.filter(c => /pragma_table_info/i.test(c.sql));
    expect(colQueries).toHaveLength(2);
    expect(colQueries[0]!.bindings).toHaveLength(90);
    expect(colQueries[1]!.bindings).toHaveLength(5);
  });

  it('creates a fresh non-FTS table and its indexes in a single DDL batch', async () => {
    const db = createMockD1();
    await ensureD1Schema(db, {
      articles: {
        schema: {
          title: { type: 'string' },
          slug: { type: 'string', unique: true },
          code: { type: 'string' },
        },
        indexes: [
          { fields: ['title'] },
          { fields: ['code'], unique: true },
        ],
      },
    });

    expect(db._batchCalls).toBe(1);
    const batch = db._batchStmts[0]!;
    expect(batch.some(sql =>
      sql.includes('CREATE TABLE IF NOT EXISTS "articles"') && sql.includes('"slug" TEXT UNIQUE'),
    )).toBe(true);
    expect(batch.some(sql => sql.includes('CREATE INDEX IF NOT EXISTS "idx_articles_title"'))).toBe(true);
    expect(batch.some(sql => sql.includes('CREATE UNIQUE INDEX IF NOT EXISTS "idx_articles_code"'))).toBe(true);
    expect(batch.some(sql => sql.includes('INSERT INTO "_meta"'))).toBe(true);
  });
});
