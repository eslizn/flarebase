import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createD1TableStorage, createDurableTableStorage } from '../lib/cloudflare/database/d1-database.js';
import { defineConfig } from '@flarebase/shared';
import { buildInternalHandlerContext } from '../lib/internal-request.js';
import { _resetD1SchemaCache } from '../lib/cloudflare/database/d1-schema-init.js';
import { setConfig } from '../lib/runtime-config.js';
import {
  normalizeSQLiteBooleanQueryOptions,
  type SQLiteQueryOptions as QueryOptions,
} from '../lib/cloudflare/database/query-engine.js';
import type { Env } from '../types.js';

type SqliteD1Statement = D1PreparedStatement & { sql: string; params: unknown[] };

interface ProviderHarness {
  database: DatabaseSync;
  request(path: string, body?: Record<string, unknown>): Promise<Response>;
  close(): void;
}

const TABLE = {
  schema: {
    title: { type: 'string' as const },
    enabled: { type: 'boolean' as const },
    score: { type: 'number' as const },
  },
  fts: ['title'],
};

function sqliteD1(database: DatabaseSync): D1Database {
  const makeStatement = (sql: string, params: unknown[] = []): SqliteD1Statement => ({
    sql,
    params,
    bind(...next: unknown[]) {
      return makeStatement(sql, next);
    },
    async all() {
      const prepared = database.prepare(sql);
      const bind: never[] = /\?\d+/.test(sql) ? [Object.fromEntries(params.map((value, index) => [String(index + 1), value])) as never] : params as never[];
      if (/^\s*(?:SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
        const rows = prepared.all(...bind) as Record<string, unknown>[];
        return { success: true, results: rows, meta: { changes: 0 } };
      }
      const result = prepared.run(...bind);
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
        for (const raw of statements) {
          results.push(await (raw as SqliteD1Statement).all());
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

function filterParam(filters: unknown[]): string {
  return encodeURIComponent(JSON.stringify(filters));
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json() as Record<string, unknown>;
  expect.soft(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

async function createD1Harness(): Promise<ProviderHarness> {
  const database = new DatabaseSync(':memory:');
  const config = defineConfig({ release: true, database: { tables: { flags: TABLE } } });
  const env = { FLAREBASE_CONFIG: config, DB: sqliteD1(database) } as unknown as Env;
  const { handlePrimaryD1Table } = await import('../lib/d1-handler.js');
  const { primaryFilterBatchBody } = await import('../lib/primary-batch-contract.js');

  const request = (path: string, body?: Record<string, unknown>) => {
    const raw = new Request(`http://internal/api/db${path}`, { method: body ? 'POST' : 'GET' });
    const route = new URL(raw.url).pathname;
    const context = buildInternalHandlerContext({ env, request: raw, body });
    return handlePrimaryD1Table(context, 'flags',
      body ? { kind: 'batch-by-filter', input: primaryFilterBatchBody.parse(body) }
        : { kind: route.endsWith('/count') ? 'count' : route.endsWith('/search') ? 'search' : 'list' });
  };

  expect((await request('/tables/flags?limit=1&includeTotal=0')).status).toBe(200);
  seedRows(database);
  return { database, request, close: () => database.close() };
}

function seedRows(database: DatabaseSync): void {
  const insert = database.prepare(
    'INSERT INTO "flags" ("id", "title", "enabled", "score") VALUES (?, ?, ?, ?)',
  );
  insert.run('false-row', 'alpha disabled', 0, 10);
  insert.run('true-row', 'alpha enabled', 1, 20);
}

async function assertBooleanFilterContract(harness: ProviderHarness): Promise<void> {
  const listCases = [
    { query: `filter=${filterParam([['enabled', '==', false]])}`, ids: ['false-row'] },
    { query: `filter=${filterParam([['enabled', '==', true]])}`, ids: ['true-row'] },
    { query: `filter=${filterParam([['enabled', '!=', false]])}`, ids: ['true-row'] },
    { query: `filter=${filterParam([['enabled', 'in', [false]]])}`, ids: ['false-row'] },
    { query: `filter=${filterParam([['enabled', 'not in', [false]]])}`, ids: ['true-row'] },
    {
      query: `orFilter=${filterParam([['enabled', '==', false], ['score', '==', 20]])}`,
      ids: ['false-row', 'true-row'],
    },
  ];

  for (const { query, ids } of listCases) {
    const body = await responseJson(await harness.request(
      `/tables/flags?${query}&sort=id:asc&limit=10&includeTotal=0`,
    ));
    const items = Array.isArray(body.items) ? body.items as Array<{ id: string }> : [];
    expect.soft(items.map(({ id }) => id)).toEqual(ids);
  }

  const projected = await responseJson(await harness.request(
    `/tables/flags?filter=${filterParam([['enabled', '==', false]])}`
      + '&fields=id,enabled&sort=score:desc&limit=1&includeTotal=0',
  ));
  expect.soft(projected.items).toEqual([{ id: 'false-row', enabled: false }]);

  const count = await responseJson(await harness.request(
    `/tables/flags/count?filter=${filterParam([['enabled', '==', false]])}`,
  ));
  expect.soft(count.total).toBe(1);

  const search = await responseJson(await harness.request(
    `/tables/flags/search?search=alpha&filter=${filterParam([['enabled', '==', false]])}`
      + '&sort=id:asc&limit=10',
  ));
  const searchItems = Array.isArray(search.items) ? search.items as Array<{ id: string }> : [];
  expect.soft(searchItems.map(({ id }) => id)).toEqual(['false-row']);

  const mutation = await responseJson(await harness.request('/tables/flags/batch-by-filter', {
    action: 'update',
    filter: [['enabled', '==', false]],
    update: { score: 99 },
  }));
  expect.soft(mutation).toMatchObject({ processed: 1, succeeded: 1 });
  expect.soft(harness.database.prepare(
    'SELECT "score" FROM "flags" WHERE "id" = ?',
  ).get('false-row')).toMatchObject({ score: 99 });
  expect.soft(harness.database.prepare(
    'SELECT "score" FROM "flags" WHERE "id" = ?',
  ).get('true-row')).toMatchObject({ score: 20 });
}

describe('Primary D1 boolean filters', () => {
  afterEach(() => {
    _resetD1SchemaCache();
    setConfig({});
  });

  it('normalizes schema booleans for every D1 filter consumer', async () => {
    const harness = await createD1Harness();
    try {
      await assertBooleanFilterContract(harness);
    } finally {
      harness.close();
    }
  });

});

describe.each(['D1', 'DO'] as const)('%s exact record selection for table hooks', (backend) => {
  it('supports null and schema boolean criteria together', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec(`
        CREATE TABLE flags (id TEXT PRIMARY KEY, title TEXT, enabled INTEGER);
        INSERT INTO flags VALUES ('match', NULL, 0), ('not-null', 'set', 0), ('enabled', NULL, 1);
      `);
      const store = backend === 'D1'
        ? createD1TableStorage(sqliteD1(database), { flags: TABLE })
        : createDurableTableStorage({
          execute: (sql, params = []) => database.prepare(sql).all(...params as SQLInputValue[]),
          transaction: (callback) => callback(),
        }, 'flags', TABLE);
      expect((await store.readEqualRecords('flags', { title: null }, 100)).map(row => row.id).sort())
        .toEqual(['enabled', 'match']);
      expect(await store.readEqualRecords('flags', { title: null, enabled: false }, 1))
        .toMatchObject([{ id: 'match' }]);
    } finally {
      database.close();
    }
  });
});

describe('SQLite boolean filter normalization boundary', () => {
  it('copies boolean scalar/set/OR values without mutating or coercing numeric fields', () => {
    const options: QueryOptions = {
      filters: [
        ['enabled', '==', false],
        ['enabled', 'in', [true, false]],
        ['score', 'in', [0, 1]],
      ],
      orFilters: [
        ['enabled', '!=', true],
        ['unknown', '==', false],
      ],
      pagination: { limit: 7 },
    };

    const normalized = normalizeSQLiteBooleanQueryOptions(options, TABLE.schema);

    expect(normalized).not.toBe(options);
    expect(normalized).toEqual({
      filters: [
        ['enabled', '==', 0],
        ['enabled', 'in', [1, 0]],
        ['score', 'in', [0, 1]],
      ],
      orFilters: [
        ['enabled', '!=', 1],
        ['unknown', '==', false],
      ],
      pagination: { limit: 7 },
    });
    expect(options.filters?.[0]?.[2]).toBe(false);
    expect(options.filters?.[1]?.[2]).toEqual([true, false]);
    expect(options.filters?.[2]?.[2]).toEqual([0, 1]);
  });

});
