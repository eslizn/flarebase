import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

import { cloudflareDeployDestroy } from '../../lib/cloudflare/deploy-destroy.js';

const { Response, AbortSignal } = globalThis;

afterEach(() => vi.restoreAllMocks());

const accountId = 'a'.repeat(32);
const database = { id: 'b'.repeat(32), name: 'fixture-primary' };
const namespace = { id: 'c'.repeat(32), name: 'fixture-kv' };

test('verifies identities and sends bounded deletes only to the bound Cloudflare account', async () => {
  const calls = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    calls.push([url, options]);
    if (options.method === 'DELETE') return new Response(null, { status: 404 });
    return Response.json({
      success: true,
      result: url.includes('/d1/')
        ? { uuid: database.id, name: database.name }
        : { id: namespace.id, title: namespace.name },
    });
  });

  const port = cloudflareDeployDestroy(accountId, 'fixture-token');
  await port.verifyDatabase(database);
  await port.verifyKv(namespace);
  assert.deepEqual(await port.deleteVerifiedKv(namespace.id), { ok: true });
  assert.equal(calls[0][0], `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${database.id}?fields=uuid,name`);
  assert.equal(calls[1][0], `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespace.id}`);
  assert.equal(calls[2][0], calls[1][0]);
  for (const [, options] of calls) {
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
  }
  assert.equal(calls[2][1].method, 'DELETE');
});

test('does not accept a mismatched verification or malformed locator', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    success: true, result: { id: namespace.id, title: 'other' },
  }));
  const port = cloudflareDeployDestroy(accountId, 'fixture-token');
  await assert.rejects(port.verifyKv(namespace), /identity does not match/);
  await assert.rejects(port.deleteVerifiedVectorIndex('unconfigured/path'), /Invalid Cloudflare/);
  assert.equal(fetch.mock.calls.length, 1);
});
