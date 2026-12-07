import assert from 'node:assert/strict';
import { test } from 'vitest';
import { cloudflareKv, cloudflareNamedKv } from '../../lib/cloudflare/kv.js';

test('Cloudflare KV port maps text, TTL seconds, opaque cursors, and delete', async () => {
  const entries = new Map();
  const lists = [];
  const writes = [];
  const kv = cloudflareKv({
    async get(key, type) {
      const raw = entries.get(key);
      return raw === undefined ? null : type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value, options) {
      writes.push({ key, options });
      entries.set(key, value);
    },
    async delete(key) { entries.delete(key); },
    async list(options) {
      lists.push(options);
      if (!options.cursor) return {
        keys: [{ name: 'room:a' }], list_complete: false, cursor: 'opaque/+1',
      };
      return { keys: [{ name: 'room:b' }], list_complete: true };
    },
  });

  assert.equal(await kv.get('room:a'), null);
  await kv.put('room:a', '10', { ttlSeconds: 60 });
  await kv.put('room:b', '20');
  assert.deepEqual(writes, [
    { key: 'room:a', options: { expirationTtl: 60 } },
    { key: 'room:b', options: undefined },
  ]);
  assert.equal(await kv.get('room:a'), '10');
  assert.equal(await kv.getJson('room:a'), 10);
  await kv.delete('room:a');
  assert.equal(await kv.get('room:a'), null);
  const first = await kv.list({ prefix: 'room:' });
  assert.deepEqual(first, { keys: ['room:a'], cursor: 'opaque/+1' });
  assert.deepEqual(await kv.list({ prefix: 'room:', cursor: first.cursor, limit: 1 }), { keys: ['room:b'] });
  assert.deepEqual(lists, [
    { prefix: 'room:', cursor: undefined },
    { prefix: 'room:', cursor: 'opaque/+1', limit: 1 },
  ]);
});

test('Cloudflare KV port does not hide provider errors or loop on a repeated cursor', async () => {
  const cause = new Error('KV unavailable');
  const kv = cloudflareKv({
    async get() { throw cause; },
    async list() { return { keys: [], list_complete: false, cursor: 'again' }; },
  });
  await assert.rejects(kv.get('room:a'), error => error === cause);
  await assert.rejects(kv.list({ prefix: 'room:', cursor: 'again' }), /did not advance/);
});

test('resolves only own named bindings that provide the KV methods', () => {
  const binding = { get() {}, put() {}, list() {}, delete() {} };
  assert.ok(cloudflareNamedKv({ APP_CACHE: binding }, 'APP_CACHE'));
  assert.equal(cloudflareNamedKv(Object.create({ APP_CACHE: binding }), 'APP_CACHE'), undefined);
  assert.equal(cloudflareNamedKv({ APP_CACHE: { list() {} } }, 'APP_CACHE'), undefined);
});
