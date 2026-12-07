import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

import { createR2Storage } from '../../lib/cloudflare/r2-storage.js';

const { ReadableStream } = globalThis;

afterEach(() => vi.restoreAllMocks());

const stored = {
  key: 'bucket/folder/file.txt', size: 10, etag: 'fixture-etag',
  uploaded: new Date('2026-12-03T00:05:00Z'),
  httpMetadata: { contentType: 'text/plain' },
  customMetadata: { owner: 'example' },
  version: 'binding-only',
};

test('translates ranged and conditional reads, distinguishing a mismatch from a missing object', async () => {
  const body = new ReadableStream();
  const get = vi.fn(async (_key, options) => {
    if (options?.onlyIf?.etagMatches === 'old-tag') return stored;
    if (options?.onlyIf?.etagMatches === 'missing-key') return null;
    return { ...stored, body };
  });
  const port = createR2Storage({ get });
  const match = await port.get(stored.key, { ifMatch: stored.etag, range: { offset: 2, length: 3 } });
  assert.deepEqual(get.mock.calls[0], [
    stored.key, { onlyIf: { etagMatches: stored.etag }, range: { offset: 2, length: 3 } },
  ]);
  assert.equal(match.body, body);
  assert.equal(match.uploadedAt, stored.uploaded);
  assert(!Object.hasOwn(match, 'version'));
  assert(!Object.hasOwn(await port.get(stored.key, { ifMatch: 'old-tag' }), 'body'));
  assert.equal(await port.get('no-key', { ifMatch: 'missing-key' }), null);
});

test('translates each atomic write condition without a read or an unconditional retry', async () => {
  const put = vi.fn(async (_key, _content, options) => options?.onlyIf?.etagMatches ? null : stored);
  const port = createR2Storage({ put });
  const reserved = await port.put(stored.key, 'a', {
    condition: { kind: 'if-absent' }, customMetadata: { state: 'claimed' },
  });
  assert.equal(reserved.etag, stored.etag);
  assert.equal(await port.put(stored.key, 'b', { condition: { kind: 'if-match', etag: 'old-tag' } }), null);
  assert.deepEqual(put.mock.calls, [
    [stored.key, 'a', { customMetadata: { state: 'claimed' }, onlyIf: { etagDoesNotMatch: '*' } }],
    [stored.key, 'b', { onlyIf: { etagMatches: 'old-tag' } }],
  ]);
});

test('preserves opaque continuation and prefixes even if the result is smaller than the page limit', async () => {
  const list = vi.fn(async ({ cursor }) => cursor
    ? { objects: [], delimitedPrefixes: [], truncated: false }
    : { objects: [stored], delimitedPrefixes: ['bucket/folder/'], cursor: 'next/=+', truncated: true });
  const port = createR2Storage({ list });
  const options = { prefix: 'bucket/', delimiter: '/', limit: 10, include: ['httpMetadata'] };
  const first = await port.list(options);
  assert.equal(first.truncated, true);
  assert.equal(first.cursor, 'next/=+');
  assert.deepEqual(first.delimitedPrefixes, ['bucket/folder/']);
  assert.deepEqual(first.objects[0].httpMetadata, stored.httpMetadata);
  assert.deepEqual(await port.list({ ...options, cursor: first.cursor }), {
    objects: [], delimitedPrefixes: [], truncated: false,
  });
  assert.deepEqual(list.mock.calls[1], [{ ...options, cursor: 'next/=+' }]);
});

test('adapts the provider multipart session without losing the receiver or completion metadata', async () => {
  const part = { partNumber: 1, etag: 'provider-part' };
  const session = {
    uploadId: 'provider-upload',
    uploadPart: vi.fn(async function () {
      assert.equal(this, session);
      return part;
    }),
    complete: vi.fn(async function () {
      assert.equal(this, session);
      return stored;
    }),
    abort: vi.fn(async function () { assert.equal(this, session); }),
  };
  const createMultipartUpload = vi.fn(async () => session);
  const resumeMultipartUpload = vi.fn(() => session);
  const port = createR2Storage({ createMultipartUpload, resumeMultipartUpload });
  const started = await port.createMultipartUpload(stored.key, { httpMetadata: stored.httpMetadata });
  const continued = port.resumeMultipartUpload(stored.key, started.uploadId);
  assert.equal(await continued.uploadPart(1, 'payload'), part);
  assert.equal((await continued.complete([part])).uploadedAt, stored.uploaded);
  await continued.abort();
  assert.deepEqual(resumeMultipartUpload.mock.calls[0], [stored.key, 'provider-upload']);
  assert.deepEqual(session.complete.mock.calls[0], [[part]]);
  assert.equal(session.abort.mock.calls.length, 1);
});
