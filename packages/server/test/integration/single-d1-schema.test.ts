import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { createD1AuthPersistence } from '../../src/lib/cloudflare/database/auth-storage.js';
import { deleteOAuthIdentity } from '../../src/lib/cloudflare/database/auth-records.js';
import { ensureAuthSchema, resetSchemaInit } from '../../src/lib/cloudflare/database/auth-indexes.js';
import { _resetD1SchemaCache, ensureD1Schema } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import { cloudflareScheduleStore } from '../../src/lib/cloudflare/scheduler.js';

it('initializes auth and business metadata separately in the same D1 database', async () => {
  const db = env.SCHEMA_ORDER_DB as D1Database;
  const authDb = createD1AuthPersistence(db);
  await ensureAuthSchema(authDb);

  // Run an actual auth transaction guard before the business metadata table exists.
  expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = '_meta'").first()).toBeNull();
  await expect(deleteOAuthIdentity(authDb, {
    accountId: 'missing-account',
    userId: 'missing-user',
    provider: 'example',
    providerUserId: 'missing-provider-user',
    remainingMethodGuard: {
      independentMethodCount: 0,
      includePasskeys: false,
      expectedAuthRevision: 0,
    },
  })).rejects.toThrow('LAST_SIGN_IN_METHOD');

  const tables = { schema_probe: { schema: { value: { type: 'string' as const } } } };
  await ensureD1Schema(db, tables);
  await db.prepare("INSERT INTO _meta (key, value) VALUES ('probe', 'business')").run();
  await db.prepare("INSERT INTO _auth_meta (key, value) VALUES ('probe', 'auth')").run();

  // Force both initializers to run again against the same persisted D1 state.
  resetSchemaInit();
  _resetD1SchemaCache();
  await ensureD1Schema(db, tables);
  await ensureAuthSchema(authDb);

  expect(await db.prepare("SELECT value FROM _meta WHERE key = 'probe'").first('value')).toBe('business');
  expect(await db.prepare("SELECT value FROM _auth_meta WHERE key = 'probe'").first('value')).toBe('auth');
  expect(await db.prepare("SELECT value FROM _meta WHERE key = 'schemaHash:schema_probe'").first('value'))
    .toEqual(expect.any(String));

  const now = Date.now();
  const itemId = 'primary-d1-schema-probe';
  await cloudflareScheduleStore(db).claimMany([{
    cron: '0 * * * *', scheduledTime: now, itemId, lane: 'system',
    now, leaseExpiresAt: now + 60_000, retry: false,
  }]);
  expect(await db.prepare('SELECT status FROM _scheduled_delivery_items WHERE item_id = ?')
    .bind(itemId).first('status')).toBe('running');
});

it('serves concurrent auth requests while warming one primary D1 schema', async () => {
  resetSchemaInit();
  const emails = [`first-${crypto.randomUUID()}@example.test`, `second-${crypto.randomUUID()}@example.test`];
  const responses = await Promise.all(emails.map(email => SELF.fetch('http://localhost/api/auth/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'LocalSchemaProbe1234!' }),
  })));
  expect(responses.map(response => response.status)).toEqual([201, 201]);
  const result = await (env.DB as D1Database).prepare('SELECT COUNT(*) AS total FROM _users WHERE email IN (?, ?)')
    .bind(...emails).first('total');
  expect(result).toBe(2);
});

it('rearms the real OAuth coordinator alarm for the next durable expiry', async () => {
  const stub = env.AUTH.get(env.AUTH.idFromName(`scheduler-alarm-probe-${crypto.randomUUID()}`));
  const now = Date.now();
  const expiresAt = now + 120_000;
  const put = await stub.fetch('http://internal/internal/oauth-state', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'future', value: 'fixture', expiresAt }),
  });
  expect(put.status).toBe(200);
  await runInDurableObject(stub, async (_actor: unknown, state: DurableObjectState) => {
    expect(await state.storage.getAlarm()).toBe(expiresAt);
    await state.storage.put('oauth:expired', { value: 'fixture', expiresAt: now - 1 });
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  await runInDurableObject(stub, async (_actor: unknown, state: DurableObjectState) => {
    expect(await state.storage.get('oauth:expired')).toBeUndefined();
    expect(await state.storage.get('oauth:future')).toMatchObject({ expiresAt });
    expect(await state.storage.getAlarm()).toBe(expiresAt);
  });
});

it('reconciles a multi-table catalog snapshot and self-heals a dropped index on real Miniflare D1', async () => {
  const db = env.DB as D1Database;
  const probeTables = {
    snapshot_parents: {
      schema: {
        slug: { type: 'string' as const, unique: true },
        title: { type: 'string' as const },
      },
      indexes: [{ fields: ['title'] }],
    },
    snapshot_children: {
      schema: {
        parentId: { type: 'string' as const, references: 'snapshot_parents' as const },
        code: { type: 'string' as const },
      },
      indexes: [{ fields: ['parentId', 'code'] }],
    },
  };

  _resetD1SchemaCache();
  await ensureD1Schema(db, probeTables);

  expect(
    await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_snapshot_parents_title'").first('name'),
  ).toBe('idx_snapshot_parents_title');
  expect(
    await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_snapshot_children_parentId_code'").first('name'),
  ).toBe('idx_snapshot_children_parentId_code');
  expect(
    await db.prepare("SELECT value FROM _meta WHERE key = 'schemaCatalog:v1'").first('value'),
  ).toEqual(expect.any(String));

  // Simulate a stale runtime / missing catalog marker alongside a missing index.
  await db.batch([
    db.prepare('DROP INDEX IF EXISTS "idx_snapshot_parents_title"'),
    db.prepare("DELETE FROM _meta WHERE key = 'schemaCatalog:v1'"),
  ]);
  expect(
    await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_snapshot_parents_title'").first('name'),
  ).toBeNull();

  _resetD1SchemaCache();
  await ensureD1Schema(db, probeTables);

  expect(
    await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_snapshot_parents_title'").first('name'),
  ).toBe('idx_snapshot_parents_title');
  expect(
    await db.prepare("SELECT value FROM _meta WHERE key = 'schemaCatalog:v1'").first('value'),
  ).toEqual(expect.any(String));
});

