import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker from '../../src/index.js';

const serviceKeys = {
  keys: [{
    kid: 'root', tier: 'root', scopes: ['*'], secretSource: 'dashboard', secretRef: 'SERVICE_KEY',
  }],
};
const priorTablesEnv = {
  ...env,
  FLAREBASE_CONFIG: JSON.stringify({
    serviceKeys,
    database: {
      tables: {
        retired_write_probe: { schema: { message: { type: 'string' } } },
        tenant_notes: {},
      },
    },
  }),
};
const primaryEnv = {
  ...env,
  FLAREBASE_CONFIG: JSON.stringify({
    serviceKeys,
    database: { tables: { transact: { schema: { label: { type: 'string' } } } } },
  }),
};

function request(path: string, bindings: typeof env, body?: object) {
  return worker.fetch(new Request('http://localhost' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': String(env.SERVICE_KEY) },
    body: body ? JSON.stringify(body) : undefined,
  }), bindings, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
}

it('does not route retired cross-table writes even with a valid Service Key', async () => {
  expect(env).not.toHaveProperty('DB_D1_SHARED');
  expect(env).not.toHaveProperty('DATABASE');
  const db = env.DB as D1Database;
  await db.prepare('CREATE TABLE retired_write_probe (id TEXT PRIMARY KEY, message TEXT)').run();
  const id = 'write-that-must-not-commit';
  const body = { operations: [{ table: 'retired_write_probe', op: 'insert', data: { id, message: 'test probe' } }] };
  for (const [path, bindings] of [
    ['/api/db/transact', primaryEnv],
    ['/api/db/shared/transact', priorTablesEnv],
    ['/api/db/tenant/example/transact', priorTablesEnv],
  ] as const) {
    const response = await request(path, bindings, body);
    expect(response.status, path).toBe(404);
  }
  await expect(db.prepare('SELECT id FROM retired_write_probe WHERE id = ?').bind(id).first()).resolves.toBeNull();

  const response = await request('/openapi.json', primaryEnv);
  expect(response.status).toBe(200);
  const { paths } = await response.json<{ paths: Record<string, unknown> }>();
  expect(Object.keys(paths).filter((path) => path.endsWith('/transact'))).toEqual([]);
});

it('keeps atomic batches on a legitimate table named transact without creating the removed guard', async () => {
  const batch = await request('/api/db/tables/transact/batch', primaryEnv, {
    inserts: [{ id: 'one', label: 'first' }, { id: 'two', label: 'second' }],
  });
  expect(batch.status, await batch.clone().text()).toBe(200);
  const db = env.DB as D1Database;
  const records = await db.prepare('SELECT id, label FROM "transact" ORDER BY id').all();
  expect(records.results).toEqual([{ id: 'one', label: 'first' }, { id: 'two', label: 'second' }]);
  await expect(db.prepare("SELECT name FROM sqlite_master WHERE name = '_flarebase_tx_guard'").first()).resolves.toBeNull();
});
