import { env, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';

const table = 'primary_upsert_notes';
const base = 'http://localhost/api/db/tables/' + table;
const readKey = 'jb_upsert-read_scope-fixture';
const writeKey = 'jb_upsert-write_scope-fixture';
const root = { 'X-FlareBase-Service-Key': env.SERVICE_KEY as string };
const write = { Authorization: 'Bearer ' + writeKey };
const read = { Authorization: 'Bearer ' + readKey };
const db = () => env.DB as D1Database;

async function configure() {
  await SELF.fetch('http://localhost/api/health');
  const previous = parseConfig();
  _resetD1SchemaCache();
  setConfig({
    release: true,
    serviceKeys: { keys: [
      { kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' },
      { kid: 'upsert-read', tier: 'scoped', scopes: ['db:table:' + table + ':read'], secretSource: 'inline', inlineSecret: readKey },
      { kid: 'upsert-write', tier: 'scoped', scopes: ['db:table:' + table + ':write'], secretSource: 'inline', inlineSecret: writeKey },
    ] },
    database: { tables: { [table]: {
      schema: {
        slug: { type: 'string', unique: true, required: true },
        code: { type: 'number', unique: true },
        enabled: { type: 'boolean', unique: true },
        name: { type: 'string', required: true },
        marker: { type: 'string' },
      },
      access: { insert: true, read: true, update: true },
      handlers: { hooks: {
        beforeInsert: (_auth, row) => row.name === 'mutate-key' ? { slug: 'changed' } : { marker: 'insert-hook' },
        beforeUpdate: async (_auth, row) => {
          if (row.id === 'race-upsert') {
            await db().prepare('UPDATE primary_upsert_notes SET marker = ? WHERE id = ?').bind('concurrent', row.id).run();
          }
          return { marker: 'update-hook' };
        },
      } },
    } } },
  });
  return () => setConfig(previous);
}

function send(body: unknown, headers: Record<string, string> = write, suffix = '?upsert=true') {
  return SELF.fetch(base + suffix, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}

async function get(id: string) {
  return SELF.fetch(base + '/' + id, { headers: root });
}

it('requires trusted credentials and applies only the branch selected by id or a unique scalar key', async () => {
  const restore = await configure();
  try {
    const row = { id: 'only-writer', slug: 'notes', code: 10, name: 'initial' };
    expect((await send(row, {})).status).toBe(403);
    expect((await send(row, read)).status).toBe(401);
    expect((await get(row.id)).status).toBe(404);

    const inserted = await send(row);
    expect(inserted.status).toBe(201);
    await expect(inserted.json()).resolves.toMatchObject({ action: 'inserted', item: { ...row, marker: 'insert-hook' } });
    expect((await send({ id: row.id, name: 'denied' }, {})).status).toBe(403);
    expect((await send({ id: row.id, name: 'denied' }, read)).status).toBe(401);
    await expect((await get(row.id)).json()).resolves.toMatchObject({ name: 'initial' });

    const updated = await send({ slug: row.slug, name: 'second' }, write, '?upsert=true&conflictTarget=slug');
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toMatchObject({ action: 'updated', item: { id: row.id, slug: row.slug, name: 'second', marker: 'update-hook' } });
    expect((await send({ code: 10, name: 'numeric-match' }, write, '?upsert=true&conflictTarget=code')).status).toBe(200);
    expect((await send({ slug: 'new', name: 'mutate-key' }, write, '?upsert=true&conflictTarget=slug')).status).toBe(400);
    expect((await send({ name: 'bad' }, write, '?upsert=true&conflictTarget=name')).status).toBe(400);
    expect((await send({ id: 'search', slug: 'reserved', name: 'reserved' })).status).toBe(400);
    const stored = await get(row.id);
    await expect(stored.json()).resolves.toMatchObject({ name: 'numeric-match', marker: 'update-hook' });
  } finally {
    restore();
  }
});

it('inserts and matches both values of a unique boolean conflict target', async () => {
  const restore = await configure();
  const suffix = '?upsert=true&conflictTarget=enabled';
  try {
    for (const enabled of [false, true]) {
      const id = `boolean-${enabled}`;
      const inserted = await send({ id, slug: id, name: 'initial', enabled }, write, suffix);
      expect(inserted.status, await inserted.clone().text()).toBe(201);
      expect(await inserted.json()).toMatchObject({ action: 'inserted', item: { id, enabled } });
      const updated = await send({ enabled, name: 'changed' }, write, suffix);
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({ action: 'updated', item: { id, enabled, name: 'changed' } });
    }
  } finally {
    restore();
  }
});

it('rejects upsert batch keys other than inserts without creating a record', async () => {
  const restore = await configure();
  const id = 'invalid-mixed-upsert';
  try {
    for (const otherOperations of [{ updates: [] }, { deletes: [] }, { updates: [], deletes: [] }]) {
      const response = await send({
        inserts: [{ id, slug: id, name: 'must not commit' }],
        ...otherOperations,
      }, write, '/batch?upsert=true');
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: 400, message: /only inserts/i });
      expect((await get(id)).status).toBe(404);
    }
  } finally {
    restore();
  }
});

it('returns results in input order and rejects duplicates and stale updates without committing part of a batch', async () => {
  const restore = await configure();
  const batch = (inserts: unknown[], headers = write) => send({ inserts }, headers, '/batch?upsert=true');
  try {
    const seed = [{ id: 'safe-upsert', slug: 'safe-upsert', name: 'original' },
      { id: 'race-upsert', slug: 'race-upsert', name: 'original' }];
    expect((await batch(seed, {})).status).toBe(403);
    expect((await batch(seed, read)).status).toBe(401);
    expect((await batch(seed)).status).toBe(200);
    const success = await batch([{ id: 'new-upsert', slug: 'new-upsert', name: 'new' },
      { id: 'safe-upsert', name: 'changed' }]);
    expect(success.status).toBe(200);
    await expect(success.json()).resolves.toMatchObject({ results: [
      { action: 'inserted', item: { id: 'new-upsert', name: 'new' } },
      { action: 'updated', item: { id: 'safe-upsert', name: 'changed' } },
    ] });
    expect((await batch([{ id: 'duplicate', name: 'a' }, { id: 'duplicate', name: 'b' }])).status).toBe(400);
    expect((await batch([{ id: 'rolled-back', slug: 'rolled-back', name: 'must not commit' },
      { id: 'safe-upsert', name: 'must not commit' }, { id: 'race-upsert', name: 'must not commit' }])).status).toBe(409);
    expect((await get('rolled-back')).status).toBe(404);
    await expect((await get('safe-upsert')).json()).resolves.toMatchObject({ name: 'changed' });
    await expect((await get('race-upsert')).json()).resolves.toMatchObject({ name: 'original', marker: 'concurrent' });
  } finally {
    restore();
  }
});
