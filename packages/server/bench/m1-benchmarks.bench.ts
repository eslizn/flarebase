import { env, SELF } from 'cloudflare:test';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseConfig, setConfig } from '../src/lib/runtime-config.js';

const table = 'http://localhost/api/db/tables/bench_records';

let restoreConfig: () => void;
beforeAll(async () => {
  const health = await SELF.fetch('http://localhost/api/health');
  expect(health.status).toBe(200);
  const original = parseConfig();
  restoreConfig = () => setConfig(original);
  setConfig({
    database: { tables: { bench_records: {
      schema: { label: { type: 'string', required: true } },
      fts: ['label'],
      access: { insert: true, read: true },
    } } },
    rateLimiting: { db: { requests: 1_000, windowSec: 60 } },
  });
});
afterAll(() => restoreConfig?.());

function request(path = '', row?: Record<string, string>) {
  return SELF.fetch(table + path, {
    method: row ? 'POST' : 'GET',
    ...(row ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(row) } : {}),
  });
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((left, right) => left - right);
  const quantile = (fraction: number) => Number(sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(2));
  return { count: sorted.length, p50Ms: quantile(0.5), p95Ms: quantile(0.95) };
}

it('measures table CRUD and indexed search through the real single-D1 Worker', async () => {
  expect(env).not.toHaveProperty('DATABASE');
  expect(Object.keys(env).filter(name => name.startsWith('DB_D1_'))).toEqual([]);
  const seed = 'bench-' + crypto.randomUUID();
  const label = 'Lean benchmark baseline';
  const samples = { insert: [] as number[], get: [] as number[], list: [] as number[], search: [] as number[] };
  const elapsed = async <T>(name: keyof typeof samples, run: () => Promise<T>) => {
    const start = performance.now();
    const result = await run();
    samples[name].push(performance.now() - start);
    return result;
  };
  const result = await request('', { id: seed, label });
  expect(result.status, await result.clone().text()).toBe(201);
  const filter = encodeURIComponent(JSON.stringify([['id', '==', seed]]));
  const totalRounds = 30;
  for (let round = 0; round < totalRounds; round++) {
    const id = `${seed}-${round}`;
    await Promise.all([
      elapsed('insert', async () => {
        const response = await request('', { id, label: `Mixed load ${round}` });
        expect(response.status).toBe(201);
        await expect(response.json()).resolves.toMatchObject({ id });
      }),
      elapsed('get', async () => {
        const response = await request('/' + seed);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ id: seed, label });
      }),
      elapsed('list', async () => {
        const response = await request(`?filter=${filter}&limit=8&includeTotal=true`);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ items: [{ id: seed }], total: 1 });
      }),
      elapsed('search', async () => {
        const response = await request('/search?search=baseline&limit=8');
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ items: [{ id: seed }] });
      }),
    ]);
  }
  const count = await (env.DB as D1Database).prepare('SELECT COUNT(*) AS total FROM bench_records').first('total');
  expect(count).toBe(totalRounds + 1);
  console.log('Primary D1 local mixed workload:', JSON.stringify(Object.fromEntries(
    Object.entries(samples).map(([operation, timings]) => [operation, summarize(timings)]),
  )));
});

it('supports positional and numbered D1 bindings', async () => {
  const db = env.DB as D1Database;
  await expect(db.prepare('SELECT ? AS value').bind('plain').first('value')).resolves.toBe('plain');
  await expect(db.prepare('SELECT ?1 AS value').bind('numbered').first('value')).resolves.toBe('numbered');
});
