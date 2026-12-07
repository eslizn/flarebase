import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { hasStorageBody, type ObjectStorage } from '../../src/lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../../src/lib/worker-storage.js';
import {
  bindSignedMultipartUploadGrant,
  claimSignedMultipartUploadGrant,
  reserveSignedMultipartUploadBytes,
  signedUploadGrantMarkerKey,
  SIGNED_MULTIPART_RESERVED_BYTES_METADATA_KEY,
  SIGNED_UPLOAD_GRANT_STATE_METADATA_KEY,
} from '../../src/lib/signed-upload-grants.js';

function storageBinding(): ObjectStorage {
  return getObjectStorage({ STORAGE: env.STORAGE as R2Bucket });
}

it('changes the stored revision after every signed multipart reservation', async () => {
  const storage = storageBinding();
  const claims = { grantId: crypto.randomUUID().replaceAll('-', ''), expiresAt: Date.now() + 60_000, maxBytes: 8 };
  const key = signedUploadGrantMarkerKey(claims);
  try {
    const claim = await claimSignedMultipartUploadGrant(storage, claims);
    await bindSignedMultipartUploadGrant(storage, claims, claim, 'fixture-upload');
    const before = (await storage.head(key))!;

    await expect(reserveSignedMultipartUploadBytes(storage, claims, 'fixture-upload', 5)).resolves.toBe(true);
    const after = (await storage.head(key))!;
    expect(after.customMetadata?.[SIGNED_MULTIPART_RESERVED_BYTES_METADATA_KEY]).toBe('5');
    expect(after.etag).not.toBe(before.etag);
    await expect(storage.put(key, 'stale', { condition: { kind: 'if-match', etag: before.etag } })).resolves.toBeNull();
  } finally {
    await storage.delete(key);
  }
});

it('enforces the signed byte budget when two part reservations read the same object revision', async () => {
  const storage = storageBinding();
  const claims = { grantId: crypto.randomUUID().replaceAll('-', ''), expiresAt: Date.now() + 60_000, maxBytes: 8 };
  const key = signedUploadGrantMarkerKey(claims);
  try {
    const claim = await claimSignedMultipartUploadGrant(storage, claims);
    await bindSignedMultipartUploadGrant(storage, claims, claim, 'fixture-upload');
    let unblock!: () => void;
    const bothRead = new Promise<void>(resolve => { unblock = resolve; });
    let reads = 0;
    const synchronized: ObjectStorage = {
      ...storage,
      async head(key) {
        const state = await storage.head(key);
        if (reads < 2) {
          if (++reads === 2) unblock();
          await bothRead;
        }
        return state;
      },
    };
    const reservations = await Promise.all([
      reserveSignedMultipartUploadBytes(synchronized, claims, 'fixture-upload', 5),
      reserveSignedMultipartUploadBytes(synchronized, claims, 'fixture-upload', 5),
    ]);
    expect(reservations.sort()).toEqual([false, true]);
    expect((await storage.head(key))?.customMetadata).toMatchObject({
      [SIGNED_MULTIPART_RESERVED_BYTES_METADATA_KEY]: '5',
      [SIGNED_UPLOAD_GRANT_STATE_METADATA_KEY]: 'failed',
    });
  } finally {
    await storage.delete(key);
  }
});

it('satisfies the object store contract on the Worker binding', async () => {
  const storage = storageBinding();
  const prefix = `port-test/${crypto.randomUUID()}/`;
  const key = prefix + 'a.txt';
  const nextKey = prefix + 'b.txt';
  try {
    expect(await storage.head(key)).toBeNull();
    expect(await storage.get(key, { ifMatch: 'unused' })).toBeNull();
    const first = await storage.put(key, '0123456789', {
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { owner: 'fixture' },
      condition: { kind: 'if-absent' },
    });
    expect(first).toMatchObject({ key, size: 10, uploadedAt: expect.any(Date) });
    expect(await storage.put(key, 'reject', { condition: { kind: 'if-absent' } })).toBeNull();

    const partial = await storage.get(key, { ifMatch: first!.etag, range: { offset: 2, length: 3 } });
    expect(partial).toMatchObject({ size: 10, etag: first!.etag });
    expect(partial && hasStorageBody(partial)).toBe(true);
    expect(await new Response(partial && hasStorageBody(partial) ? partial.body : null).text()).toBe('234');
    const wrongVersion = await storage.get(key, { ifMatch: 'stale-etag' });
    expect(wrongVersion && hasStorageBody(wrongVersion)).toBe(false);
    expect(wrongVersion).toMatchObject({ etag: first!.etag });

    const multipart = await storage.createMultipartUpload(nextKey, { httpMetadata: { contentType: 'text/plain' } });
    const resumed = storage.resumeMultipartUpload(nextKey, multipart.uploadId);
    const part = await resumed.uploadPart(1, 'multipart body');
    const completed = await resumed.complete([part]);
    expect(completed).toMatchObject({ key: nextKey, size: 14, httpMetadata: { contentType: 'text/plain' } });

    const page = await storage.list({ prefix, limit: 1, include: ['httpMetadata', 'customMetadata'] });
    expect(page.objects).toMatchObject([{ key, customMetadata: { owner: 'fixture' } }]);
    expect(page.truncated).toBe(true);
    if (!page.truncated) throw new Error('Missing continuation');
    expect((await storage.list({ prefix, cursor: page.cursor })).objects).toMatchObject([{ key: nextKey }]);
  } finally {
    await storage.delete([key, nextKey]);
  }
});
