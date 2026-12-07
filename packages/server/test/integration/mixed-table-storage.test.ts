import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { createDurableTableStorage } from '../../src/lib/cloudflare/database/do-database.js';
import { expect, it } from 'vitest';
import type { Env } from '../../src/types.js';
import type { TableStorageDO } from '../../src/durable-objects/table-storage-do.js';

const bindings = env as unknown as Env;
const jobs = 'mixed_do_jobs';

function api(table: string, path = '', body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  return SELF.fetch(`http://localhost/api/db/tables/${table}${path}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: {
      'Content-Type': 'application/json',
      'X-FlareBase-Service-Key': 'test-service-key-for-admin',
    } } : {}),
  });
}

it('uses one D1 and two isolated DO tables through the same HTTP contract', async () => {
  const id = `shared-${crypto.randomUUID()}`;
  for (const [table, title] of [
    ['mixed_d1_probe', 'primary records'],
    [jobs, 'visible progress'],
    ['mixed_do_notes', 'other object'],
  ]) {
    const response = await api(table, '', { id, title });
    expect(response.status, await response.clone().text()).toBe(201);
    const get = await api(table, `/${id}`);
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({ id, title });
  }
  const physical = await bindings.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mixed_d1_probe','mixed_do_jobs','mixed_do_notes')",
  ).all();
  expect(physical.results).toEqual([{ name: 'mixed_d1_probe' }]);

  const hidden = `hidden-${crypto.randomUUID()}`;
  expect((await api(jobs, '', { id: hidden, title: 'hidden progress', visible: false })).status).toBe(201);
  expect((await api(jobs, `/${hidden}`)).status).toBe(403);
  const search = await api(jobs, '/search?search=progress');
  expect(search.status, await search.clone().text()).toBe(200);
  const result = await search.json<{ items: { id: string }[] }>();
  expect(result.items.map(item => item.id)).toContain(id);
  expect(result.items.map(item => item.id)).not.toContain(hidden);
  const update = await api(jobs, `/${id}`, { title: 'updated progress' }, 'PATCH');
  expect(update.status, await update.clone().text()).toBe(200);
  expect(await update.json()).toMatchObject({ id, title: 'updated progress' });

});

it('rolls back a DO batch if a later row fails its unique constraint', async () => {
  const label = crypto.randomUUID();
  const first = `batch-${label}`;
  const second = `duplicate-${label}`;
  const response = await api('mixed_do_notes', '/batch', {
    inserts: [{ id: first, title: label }, { id: second, title: label }],
  });
  expect(response.status, await response.clone().text()).toBe(409);
  expect((await api('mixed_do_notes', `/${first}`)).status).toBe(404);
  expect((await api('mixed_do_notes', `/${second}`)).status).toBe(404);
});

it('rejects table substitution at the private namespace boundary', async () => {
  const namespace = bindings.TABLE_STORAGE!;
  const wrong = namespace.get(namespace.idFromName('flarebase:table:mixed_do_notes'));
  const response = await wrong.fetch('https://table-storage.internal/operation', {
    method: 'POST',
    body: JSON.stringify({ table: jobs, method: 'prepare', args: [] }),
  });
  expect(response.status).toBe(404);
});

it('rolls back DO data, schema and version when an upgrade fails, then retries', async () => {
  const namespace = bindings.TABLE_STORAGE as DurableObjectNamespace<TableStorageDO>;
  const stub = namespace.get(namespace.idFromName('isolated-upgrade-adapter-test'));
  await runInDurableObject(stub, async (_instance, state) => {
    const db = {
      execute: (sql: string, params: readonly unknown[] = []) => state.storage.sql.exec(sql, ...params).toArray(),
      transaction: <T>(callback: () => T) => state.storage.transactionSync(callback),
    };
    const before = createDurableTableStorage(db, 'jobs', { schema: { title: { type: 'string' } } });
    await before.schema.ensureReady();
    await before.insertRecord('jobs', { id: 'original', title: 'before' });
    const schema = { title: { type: 'string' as const }, added: { type: 'number' as const } };
    const migration = { version: 2, description: 'Update a row before failing' };
    const broken = createDurableTableStorage(db, 'jobs', { schema, migrations: [{
      ...migration, up: "UPDATE jobs SET title = 'partially applied'; INSERT INTO missing_table VALUES (1);",
    }] });
    await expect(broken.schema.ensureReady()).rejects.toThrow(/missing_table/);
    expect(db.execute('PRAGMA table_info("jobs")').map(row => row.name)).not.toContain('added');
    expect(db.execute("SELECT value FROM _meta WHERE key = 'migration_version:jobs'")).toEqual([]);
    expect(await before.readRecord('jobs', 'original')).toMatchObject({ title: 'before' });

    const repaired = createDurableTableStorage(db, 'jobs', { schema, migrations: [{
      ...migration, up: "UPDATE jobs SET added = 20 WHERE id = 'original';",
    }] });
    await repaired.schema.ensureReady();
    expect(await repaired.readRecord('jobs', 'original')).toMatchObject({ title: 'before', added: 20 });
    expect(db.execute("SELECT value FROM _meta WHERE key = 'migration_version:jobs'")).toEqual([{ value: '2' }]);
  });
});

it('publishes DO table Live changes only after a successful commit', async () => {
  const tag = crypto.randomUUID();
  const table = 'mixed_do_notes';
  const channel = `dblive:${table}`;
  const signup = await SELF.fetch('http://localhost/api/auth/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `mixed-live-${tag}@example.test`, password: 'LocalTestMixed123!' }),
  });
  expect(signup.status, await signup.clone().text()).toBe(201);
  const { accessToken } = await signup.json<{ accessToken: string }>();
  const upgrade = await SELF.fetch(`http://localhost/api/db/subscribe?table=${table}`, { headers: { Upgrade: 'websocket' } });
  expect(upgrade.status).toBe(101);
  const socket = upgrade.webSocket!;
  socket.accept();
  const waitFor = (type: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (message.type !== type) return;
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      resolve(message);
    };
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage);
      reject(new Error(`No DO Live message: ${type}`));
    }, 5000);
    socket.addEventListener('message', onMessage);
  });
  const changes: Record<string, unknown>[] = [];
  try {
    const authenticated = waitFor('auth_success');
    socket.send(JSON.stringify({ type: 'auth', token: accessToken, sdkVersion: '0.1.0' }));
    await authenticated;
    const subscribed = waitFor('subscribed');
    socket.send(JSON.stringify({ type: 'subscribe', channel }));
    expect(await subscribed).toMatchObject({ channel });

    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (message.type === 'db_change' || message.type === 'db_changes') changes.push(message);
    });
    const rejected = await api(table, '/batch', {
      inserts: [{ id: `failed-${tag}`, title: tag }, { id: `also-failed-${tag}`, title: tag }],
    });
    expect(rejected.status).toBe(409);
    const committedId = `committed-${tag}`;
    const delivered = waitFor('db_change');
    expect((await api(table, '', { id: committedId, title: tag })).status).toBe(201);
    expect(await delivered).toMatchObject({ channel, docId: committedId, changeType: 'added' });
    expect(changes).toEqual([expect.objectContaining({ docId: committedId })]);
  } finally {
    socket.close();
  }
});

it.each(['d1', 'do'] as const)('preserves renamed values and atomically promotes a configured %s index', async storage => {
  const name = 'upgrade_probe';
  const text = { type: 'string' as const };
  const original = { schema: { handle: text, email: text }, indexes: [{ fields: ['email'] }] };
  const desired = {
    schema: { displayName: text, email: text, added: text },
    indexes: [{ fields: ['email'], unique: true }],
    migrations: [{ version: 2, description: 'rename handle', up: 'ALTER TABLE "upgrade_probe" RENAME COLUMN "handle" TO "displayName"' }],
  };
  const exercise = async (
    apply: (config: typeof original | typeof desired) => Promise<void>,
    exec: (sql: string) => Promise<unknown[]>,
  ) => {
    await apply(original);
    await exec("INSERT INTO upgrade_probe(id,handle,email) VALUES ('1','Alice','same'),('2','Bob','same')");
    await expect(apply(desired)).rejects.toThrow(/unique/i);
    expect(await exec("SELECT handle FROM upgrade_probe WHERE id='1'")).toEqual([{ handle: 'Alice' }]);
    expect(await exec("SELECT value FROM _meta WHERE key='migration_version:upgrade_probe'")).toEqual([]);
    await exec("DELETE FROM upgrade_probe WHERE id='2'");
    await apply(desired);
    expect(await exec("SELECT displayName, added FROM upgrade_probe WHERE id='1'")).toEqual([{ displayName: 'Alice', added: null }]);
    await expect(exec("INSERT INTO upgrade_probe(id, email) VALUES ('3','same')")).rejects.toThrow(/unique/i);
    await apply(desired); // same catalog on restart
  };
  if (storage === 'd1') {
    const { ensureD1Schema, _resetD1SchemaCache } = await import('../../src/lib/cloudflare/database/d1-schema-init.js');
    const db = env.SCHEMA_MIGRATION_DB as D1Database;
    await exercise(async config => {
      _resetD1SchemaCache();
      await ensureD1Schema(db, { [name]: config });
    }, async sql => (await db.prepare(sql).all()).results);
  } else {
    const namespace = bindings.TABLE_STORAGE as DurableObjectNamespace<TableStorageDO>;
    await runInDurableObject(namespace.get(namespace.idFromName(crypto.randomUUID())), async (_instance, state) => {
      const db = {
        execute: (sql: string, params: readonly unknown[] = []) => state.storage.sql.exec(sql, ...params).toArray(),
        transaction: <T>(cb: () => T) => state.storage.transactionSync(cb),
      };
      await exercise(config => createDurableTableStorage(db, name, config).schema.ensureReady(), async sql => db.execute(sql));
    });
  }
});
