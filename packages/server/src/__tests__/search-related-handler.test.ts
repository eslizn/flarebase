import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineConfig } from '@flarebase/shared';

import { _resetD1SchemaCache } from '../lib/cloudflare/database/d1-schema-init.js';
import { setConfig } from '../lib/runtime-config.js';
import { buildFunctionContext } from '../lib/functions.js';
import type { Env } from '../types.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

type SqliteD1Statement = D1PreparedStatement & { sql: string; params: unknown[] };

function sqliteD1(database: DatabaseSync): D1Database {
  const makeStatement = (sql: string, params: unknown[] = []): SqliteD1Statement => ({
    sql,
    params,
    bind(...next: unknown[]) {
      return makeStatement(sql, next);
    },
    async all() {
      const prepared = database.prepare(sql);
      if (/^\s*(?:SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
        return {
          success: true,
          results: prepared.all(...(params as never[])) as Record<string, unknown>[],
          meta: { changes: 0 },
        };
      }
      const result = prepared.run(...(params as never[]));
      return { success: true, results: [], meta: { changes: Number(result.changes) } };
    },
    async run() {
      const result = database.prepare(sql).run(...(params as never[]));
      return { success: true, results: [], meta: { changes: Number(result.changes) } };
    },
    async first<T>() {
      return (database.prepare(sql).get(...(params as never[])) ?? null) as T | null;
    },
  }) as unknown as SqliteD1Statement;

  return {
    prepare: makeStatement,
    async batch(statements: D1PreparedStatement[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) {
          results.push(await (statement as SqliteD1Statement).all());
        }
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

function relationTables() {
  return {
    pages: {
      schema: {
        workspaceId: { type: 'string' as const, required: true },
        parentId: { type: 'string' as const },
        parentType: { type: 'string' as const },
        notionImportStaging: { type: 'boolean' as const },
        inTrash: { type: 'boolean' as const },
        title: { type: 'text' as const },
      },
    },
    blocks: {
      schema: {
        pageId: { type: 'string' as const, required: true, references: 'pages' },
        plainText: { type: 'text' as const },
      },
    },
  };
}

function relatedInput(relationTable = 'pages') {
  return {
    query: 'needle',
    order: [{ field: 'id', direction: 'asc' }],
    limit: 10,
    includeTotal: true,
    relation: {
      localField: 'pageId',
      table: relationTable,
      whereAll: [
        ['workspaceId', '==', 'ws-1'],
        ['notionImportStaging', 'is-not-true'],
        ['inTrash', 'is-not-true'],
      ],
    },
  };
}

describe('trusted related-search handler', () => {
  afterEach(() => {
    _resetD1SchemaCache();
    setConfig({});
  });

  it('runs the same validated relation through the internal admin proxy and D1 handler', async () => {
    const database = new DatabaseSync(':memory:');
    const config = defineConfig({
      release: true,
      database: { tables: relationTables() },
    });
    const env = {
      FLAREBASE_CONFIG: config,
      DB: sqliteD1(database),
    } as unknown as Env;
    const { admin } = buildFunctionContext({
      request: new Request('http://internal/functions/related-search'),
      auth: null,
      config,
      env,
    });
    await admin.table('blocks').limit(1).includeTotal(false).getList();
    database.prepare(
      'INSERT INTO pages (id, workspaceId, parentId, parentType, notionImportStaging, inTrash, title) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('visible', 'ws-1', null, 'workspace', 0, 0, 'Visible');
    database.prepare(
      'INSERT INTO pages (id, workspaceId, parentId, parentType, notionImportStaging, inTrash, title) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('staging', 'ws-1', null, 'workspace', 1, 0, 'Staging');
    database.prepare(
      'INSERT INTO pages (id, workspaceId, parentId, parentType, notionImportStaging, inTrash, title) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('visible-2', 'ws-1', null, 'workspace', 0, 0, 'Visible 2');
    database.prepare('INSERT INTO blocks (id, pageId, plainText) VALUES (?, ?, ?)')
      .run('visible-a', 'visible', 'needle visible a');
    database.prepare('INSERT INTO blocks (id, pageId, plainText) VALUES (?, ?, ?)')
      .run('visible-b', 'visible', 'needle visible b');
    database.prepare('INSERT INTO blocks (id, pageId, plainText) VALUES (?, ?, ?)')
      .run('visible-next', 'visible-2', 'alternate visible next');
    database.prepare('INSERT INTO blocks (id, pageId, plainText) VALUES (?, ?, ?)')
      .run('staging-block', 'staging', 'needle hidden');

    const table = admin.table('blocks') as unknown as {
      searchRelated(input: unknown): Promise<{
        items: Array<{ id: string }>;
        total: number | null;
        hasMore: boolean;
        cursor: { values: string[] } | null;
      }>;
    };
    const input = {
      ...relatedInput(),
      queryVariants: ['alternate'],
      order: [
        { field: 'pageId', direction: 'asc' },
        { field: 'id', direction: 'asc' },
      ],
      limit: 1,
    };
    const first = await table.searchRelated(input);

    expect(first.items.map(({ id }) => id)).toEqual(['visible-a']);
    expect(first.total).toBe(3);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toEqual({ values: ['visible', 'visible-a'] });

    const second = await table.searchRelated({ ...input, after: first.cursor });
    expect(second.items.map(({ id }) => id)).toEqual(['visible-b']);
    expect(second.hasMore).toBe(true);
    expect(second.cursor).toEqual({ values: ['visible', 'visible-b'] });

    const third = await table.searchRelated({ ...input, after: second.cursor });
    expect(third.items.map(({ id }) => id)).toEqual(['visible-next']);
    expect(third.hasMore).toBe(false);
    expect(third.cursor).toBeNull();
    database.close();
  });
});
