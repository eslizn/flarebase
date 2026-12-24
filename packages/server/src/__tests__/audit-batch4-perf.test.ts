import { describe, expect, it } from 'vitest';
import {
  FCM_SEND_CONCURRENCY,
  KV_READ_CONCURRENCY,
  mapSettledWithConcurrency,
  mapWithConcurrency,
} from '../lib/concurrency.js';
import {
  createD1TableStorage,
  type D1RecordStatement,
} from '../lib/cloudflare/database/d1-database.js';
import { handlePrimaryD1Table } from '../lib/d1-handler.js';
import { setConfig } from '../lib/runtime-config.js';

function makeStatement(
  sql: string,
  onExecute: (sql: string, params: unknown[]) => Promise<unknown>,
): D1RecordStatement {
  let bound: unknown[] = [];
  const stmt: D1RecordStatement = {
    bind(...values: unknown[]) {
      bound = values;
      return stmt;
    },
    async first<T>() {
      return (await onExecute(sql, bound)) as T | null;
    },
    async all<T>() {
      return { results: (await onExecute(sql, bound)) as T[] };
    },
    async run() {
      return onExecute(sql, bound);
    },
  };
  return stmt;
}

describe('Audit Batch 4 performance optimizations', () => {
  it('bounds concurrency and preserves input order in mapWithConcurrency and mapSettledWithConcurrency', async () => {
    expect(FCM_SEND_CONCURRENCY).toBe(25);
    expect(KV_READ_CONCURRENCY).toBe(16);

    let active = 0;
    let peak = 0;
    const inputs = [40, 10, 30, 5, 25, 15, 20];

    const values = await mapWithConcurrency(inputs, 3, async (delayMs, idx) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      active -= 1;
      return `${idx}:${delayMs}`;
    });

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(values).toEqual(inputs.map((delayMs, idx) => `${idx}:${delayMs}`));

    const settled = await mapSettledWithConcurrency([1, 2, 3, 4], 2, async (item) => {
      if (item === 2) throw new Error('boom-2');
      return item * 10;
    });
    expect(settled[0]).toEqual({ status: 'fulfilled', value: 10 });
    expect(settled[1]).toMatchObject({ status: 'rejected' });
    expect((settled[1] as PromiseRejectedResult).reason.message).toBe('boom-2');
    expect(settled[2]).toEqual({ status: 'fulfilled', value: 30 });
    expect(settled[3]).toEqual({ status: 'fulfilled', value: 40 });
  });

  it('caches _flarebase_batch_guard init after success and auto-recovers on missing table error', async () => {
    const seenBatches: string[][] = [];
    const preparedSql: string[] = [];
    let failMissingGuardOnce = false;

    const db = {
      prepare(sql: string) {
        preparedSql.push(sql);
        const stmt = makeStatement(sql, async () => null);
        return Object.assign(stmt, { __sql: sql });
      },
      async batch<T>(statements: D1RecordStatement[]) {
        const sqls = statements.map((s) => (s as unknown as { __sql: string }).__sql);
        seenBatches.push(sqls);
        if (failMissingGuardOnce) {
          failMissingGuardOnce = false;
          throw new Error('D1_ERROR', {
            cause: new Error('no such table: _flarebase_batch_guard'),
          });
        }
        return sqls.map(() => ({ results: [{ id: 'row-1' }] as T[] }));
      },
    };

    const store = createD1TableStorage(db, { notes: {} });
    const mutations = [{ kind: 'insert' as const, values: { id: 'row-1', title: 'hi' } }];

    // First batch includes CREATE TABLE IF NOT EXISTS _flarebase_batch_guard
    await store.commitBatch('notes', mutations);
    expect(seenBatches[0]![0]).toContain('CREATE TABLE IF NOT EXISTS "_flarebase_batch_guard"');

    // Second batch on same D1 binding omits CREATE TABLE IF NOT EXISTS
    await store.commitBatch('notes', mutations);
    expect(seenBatches[1]![0]).not.toContain('CREATE TABLE IF NOT EXISTS "_flarebase_batch_guard"');

    // Simulated missing table triggers one-shot recovery retry with CREATE TABLE IF NOT EXISTS
    failMissingGuardOnce = true;
    await store.commitBatch('notes', mutations);
    expect(seenBatches[2]![0]).not.toContain('CREATE TABLE IF NOT EXISTS "_flarebase_batch_guard"');
    expect(seenBatches[3]![0]).toContain('CREATE TABLE IF NOT EXISTS "_flarebase_batch_guard"');

    // Subsequent batch skips guard DDL again after recovery succeeded
    await store.commitBatch('notes', mutations);
    expect(seenBatches[4]![0]).not.toContain('CREATE TABLE IF NOT EXISTS "_flarebase_batch_guard"');
  });

  it('skips redundant DO prepare RPC when handlePrimaryD1Table accesses a DO-backed table', async () => {
    const calledMethods: string[] = [];
    const tableStorage = {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({
        async fetch(_url: string, init?: RequestInit) {
          const payload = JSON.parse(String(init?.body)) as { method: string };
          calledMethods.push(payload.method);
          return Response.json({ value: { id: 'doc-1', title: 'ok' } });
        },
      }),
    };

    setConfig({
      database: {
        tables: {
          do_notes: {
            storage: 'do',
            access: { read: () => true },
          },
        },
      },
    });
    const c = {
      env: { TABLE_STORAGE: tableStorage },
      req: {
        url: 'https://example.test/api/db/tables/do_notes/doc-1',
        raw: new Request('https://example.test/api/db/tables/do_notes/doc-1'),
        header: () => undefined,
      },
      get: (key: string) => (key === 'auth' ? null : undefined),
      json: (body: unknown, status = 200) => Response.json(body, { status }),
    };

    try {
      const res = await handlePrimaryD1Table(
        c as never,
        'do_notes',
        { kind: 'get', id: 'doc-1' },
      );
      expect(res.status).toBe(200);
      expect(calledMethods).toEqual(['readRecord']);
      expect(calledMethods).not.toContain('prepare');
    } finally {
      setConfig({});
    }
  });
});
