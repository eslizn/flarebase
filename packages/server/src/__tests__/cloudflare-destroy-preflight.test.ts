import { cloudflareDeployDestroy } from '../lib/cloudflare/deploy-destroy.js';
import type { CloudflareDeploymentCleanup } from '../lib/cloudflare/deploy-destroy-types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  destroyVerifiedDeployment, verifySelfDestructStorage, verifySelfDestructVectorize, type DeployManifest,
} from '../lib/cloudflare-destroy-preflight.js';

const account = 'a'.repeat(32);
const id = 'b'.repeat(32);
const d1Id = '1'.repeat(32);
const external = '2'.repeat(32);
const worker = { name: 'sample-worker', id: 'c'.repeat(32), createdOn: '2026-12-02T00:00:00.000Z' };
const workerResponse = () => Response.json({ success: true, result: {
  name: worker.name, id: worker.id, created_on: worker.createdOn, tags: [],
} });
const manifest = (): DeployManifest => ({
  version: 2, accountId: account, worker: { name: worker.name, url: '', ownership: { format: 'lean-core-v1', id: worker.id, createdOn: worker.createdOn } },
  resources: [
    { type: 'd1_database', name: 'primary', binding: 'DB', id: d1Id, managed: true, source: 'created',
      metadata: { primaryD1Ownership: 'lean-core-v1', resourceName: 'sample-d1' } },
    { type: 'kv_namespace', name: 'internal', binding: 'KV', id, managed: true, source: 'created',
      metadata: { kvOwnership: 'lean-core-v1', resourceName: 'sample-kv' } },
    { type: 'kv_namespace', name: 'external', binding: 'EXTERNAL_KV', id: external, managed: false, source: 'manual' },
  ],
});

const indexGeneration = '2026-12-02T01:02:03.123456789Z';
const tag = 'flarebase:lean-core-v1:' + 'f'.repeat(32);
const vectorize = (): DeployManifest['resources'][number] => ({
  type: 'vectorize', name: 'search', binding: 'SEARCH', id: 'sample-search', managed: true, source: 'created',
  metadata: { vectorizeOwnership: 'lean-core-v1', vectorizeCreatedOn: indexGeneration, vectorizeOwnershipTag: tag },
});

afterEach(() => vi.unstubAllGlobals());

describe('Dashboard verified destruction', () => {
  function fixture() {
    const calls: string[] = [];
    const service = (kind: string) => vi.fn(async () => { calls.push(kind); });
    const remove = (kind: string) => vi.fn(async () => { calls.push(kind); return { ok: true as const }; });
    const management = {
      verifyWorker: service('verify-worker'),
      verifyDatabase: service('verify-database'),
      verifyKv: service('verify-kv'),
      verifyVectorIndex: service('verify-vector'),
      verifyBucket: service('verify-r2'),
      verifyCaptcha: service('verify-captcha'),
      deleteWorker: service('delete-worker'),
      deleteBucket: service('delete-r2'),
      deleteCaptcha: service('delete-captcha'),
      deleteVerifiedDatabase: remove('delete-database'),
      deleteVerifiedKv: remove('delete-kv'),
      deleteVerifiedVectorIndex: remove('delete-vector'),
    } satisfies CloudflareDeploymentCleanup;
    const value = manifest();
    value.resources.push(vectorize(), {
      type: 'r2_bucket', name: 'fixture-bucket', id: 'fixture-bucket', binding: 'STORAGE',
      managed: true, source: 'created',
      metadata: { r2Ownership: 'lean-core-v1', r2CreationDate: worker.createdOn, jurisdiction: 'default' },
    });
    return { calls, management, value };
  }

  it('verifies every managed identity first, checks Vectorize again, and keeps KV until after deleting the Worker', async () => {
    const { calls, management, value } = fixture();
    const verified = await verifySelfDestructStorage(value, account, management);
    const result = await destroyVerifiedDeployment(value, verified, management);

    expect(result).toMatchObject({
      success: true,
      deleted: ['R2 fixture-bucket', 'D1 primary', 'Vectorize search', 'Worker sample-worker', 'KV internal'],
      failed: [],
    });
    expect(calls).toEqual([
      'verify-worker', 'verify-database', 'verify-kv', 'verify-vector', 'verify-r2',
      'delete-r2', 'delete-database', 'verify-vector', 'delete-vector', 'delete-worker', 'delete-kv',
    ]);
    expect(management.deleteVerifiedKv).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('never deletes the Worker or KV when verified R2 cleanup fails', async () => {
    const { management, value } = fixture();
    const verified = await verifySelfDestructStorage(value, account, management);
    management.deleteBucket.mockRejectedValueOnce(new Error('purge still pending'));

    await expect(destroyVerifiedDeployment(value, verified, management)).resolves.toMatchObject({
      success: false, deleted: [], failed: [{ resource: 'R2 fixture-bucket', error: 'purge still pending' }],
    });
    expect(management.deleteVerifiedDatabase).not.toHaveBeenCalled();
    expect(management.deleteWorker).not.toHaveBeenCalled();
    expect(management.deleteVerifiedKv).not.toHaveBeenCalled();
  });
});

describe('Dashboard recheck before deleting a Vectorize index', () => {
  it('returns only the exact verified index name from a non-redirecting read', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ success: true, result: {
      name: 'sample-search', created_on: indexGeneration, description: tag,
    } }));
    vi.stubGlobal('fetch', request);
    await expect(verifySelfDestructVectorize(vectorize(), cloudflareDeployDestroy(account, 'fixture-token'))).resolves.toBe('sample-search');
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/vectorize/v2/indexes/sample-search`);
    expect(options.method ?? 'GET').toBe('GET');
    expect(options.redirect).toBe('error');
  });

  it('rejects a missing or remarked index, and makes no request for unverified local identity', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ success: true, result: {
        name: 'sample-search', created_on: indexGeneration, description: 'not the recorded tag',
      } }));
    vi.stubGlobal('fetch', request);
    expect(() => cloudflareDeployDestroy('wrong-account', 'fixture-token')).toThrow(/Cloudflare account and API token/);
    await expect(verifySelfDestructVectorize({ ...vectorize(), managed: false }, cloudflareDeployDestroy(account, 'fixture-token'))).rejects.toThrow(/unverified Vectorize/);
    expect(request).not.toHaveBeenCalled();
    await expect(verifySelfDestructVectorize(vectorize(), cloudflareDeployDestroy(account, 'fixture-token'))).rejects.toThrow(/HTTP 404/);
    await expect(verifySelfDestructVectorize(vectorize(), cloudflareDeployDestroy(account, 'fixture-token'))).rejects.toThrow(/remote index generation/);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('Dashboard destroy storage preflight', () => {
  it('verifies the two owned resources in the exact account, not external KV', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(workerResponse())
      .mockResolvedValueOnce(Response.json({ success: true, result: { uuid: d1Id, name: 'sample-d1' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: { id, title: 'sample-kv' } }));
    vi.stubGlobal('fetch', request);
    await verifySelfDestructStorage(manifest(), account, cloudflareDeployDestroy(account, 'test-token'));
    expect(request.mock.calls.map(args => args[0])).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/${worker.name}`,
      `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${d1Id}?fields=uuid,name`,
      `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${id}`,
    ]);
    expect(request.mock.calls.every(args => (args[1].method ?? 'GET') === 'GET')).toBe(true);
  });

  it('rejects account mismatches and old, duplicate or unsafe manifest entries before any requests', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const wrongAccount = { ...manifest(), accountId: 'f'.repeat(32) };
    const legacy = manifest();
    delete legacy.resources[1].metadata;
    const duplicate = manifest();
    duplicate.resources.push({ ...duplicate.resources[1] });
    const invalid = manifest();
    invalid.resources[1].id = '../x';
    for (const value of [wrongAccount, legacy, duplicate, invalid]) {
      await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/manifest/);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('stops on renamed KV or failed Cloudflare lookup before any mutation', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(workerResponse())
      .mockResolvedValueOnce(Response.json({ success: true, result: { uuid: d1Id, name: 'sample-d1' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: { id, title: 'renamed-kv' } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', request);
    await expect(verifySelfDestructStorage(manifest(), account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/identity does not match/);
    await expect(verifySelfDestructStorage(manifest(), account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/HTTP 403/);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls.every(args => (args[1].method ?? 'GET') === 'GET')).toBe(true);
  });

  it('validates managed Vectorize generation in preflight, ignores external Vectorize, and rejects changed timestamps', async () => {
    const value = manifest();
    value.resources.push(vectorize(), {
      type: 'vectorize', name: 'other', binding: 'EXTERNAL', id: 'external',
      managed: false, source: 'manual',
    });
    const request = vi.fn()
      .mockResolvedValueOnce(workerResponse())
      .mockResolvedValueOnce(Response.json({ success: true, result: { uuid: d1Id, name: 'sample-d1' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: { id, title: 'sample-kv' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: {
        name: 'sample-search', created_on: '2026-12-02T01:02:03.123456790Z', description: tag,
      } }));
    vi.stubGlobal('fetch', request);
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/remote index generation/);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[3][0]).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${account}/vectorize/v2/indexes/sample-search`,
    );
    expect(request.mock.calls.every(args => (args[1].method ?? 'GET') === 'GET')).toBe(true);
    expect(request.mock.calls.some(args => String(args[0]).includes('/external'))).toBe(false);
  });

  it('rejects an unmarked Vectorize record locally without using the Worker account token', async () => {
    const value = manifest();
    value.resources.push({ ...vectorize(), metadata: undefined });
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/unverified Vectorize/);
    expect(request).not.toHaveBeenCalled();
  });

  it('requires R2 provenance and compares the generation in the recorded jurisdiction before returning a cleanup target', async () => {
    const value = manifest();
    type Resource = DeployManifest['resources'][number];
    const creation_date = '2026-12-02T00:01:02.123456789Z';
    const bucket: Resource = {
      type: 'r2_bucket', name: 'sample-storage', id: 'sample-storage', binding: 'STORAGE', managed: true, source: 'created',
      metadata: { r2Ownership: 'lean-core-v1', r2CreationDate: creation_date, jurisdiction: 'eu' },
    };
    value.resources.push({ ...bucket, metadata: undefined });
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/unverified R2 bucket/);
    expect(mock).not.toHaveBeenCalled();

    value.resources[3] = bucket;
    const fakeReads = (remoteDate: string) => vi.fn()
      .mockResolvedValueOnce(workerResponse())
      .mockResolvedValueOnce(Response.json({ success: true, result: { uuid: d1Id, name: 'sample-d1' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: { id, title: 'sample-kv' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: {
        name: 'sample-storage', jurisdiction: 'eu', creation_date: remoteDate,
      } }));
    const stale = fakeReads('2026-12-02T00:01:02.123456790Z');
    vi.stubGlobal('fetch', stale);
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/bucket generation/);
    const live = fakeReads(creation_date);
    vi.stubGlobal('fetch', live);
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).resolves.toEqual({
      worker, turnstile: null, buckets: [{ name: 'sample-storage', jurisdiction: 'eu', creationDate: creation_date }],
    });
    expect(live.mock.calls[3][0]).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/sample-storage`);
    expect(live.mock.calls[3][1].headers['cf-r2-jurisdiction']).toBe('eu');
    expect(live.mock.calls.every(args => (args[1].method ?? 'GET') === 'GET')).toBe(true);
  });

  it('refuses to verify any storage if the immutable Worker ID changed or the name lacks provenance', async () => {
    const noProof = manifest();
    delete noProof.worker.ownership;
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ success: true, result: {
      name: worker.name, id: 'd'.repeat(32), created_on: worker.createdOn, tags: [],
    } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(verifySelfDestructStorage(noProof, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/no verified Worker ownership/);
    await expect(verifySelfDestructStorage(manifest(), account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/immutable ID/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/workers/workers/sample-worker');
  });

  it('checks the Turnstile site key and generation in the same account and never treats a Worker name as proof', async () => {
    const value = manifest();
    const siteKey = 'sample-site-key';
    value.resources.push({
      type: 'turnstile_widget', name: worker.name + '-captcha', id: siteKey, managed: true, source: 'created',
      metadata: { siteKey, turnstileOwnership: 'lean-core-v1', turnstileCreatedOn: worker.createdOn, turnstileWorkerId: 'd'.repeat(32) },
    });
    const mock = vi.fn()
      .mockResolvedValueOnce(workerResponse())
      .mockResolvedValueOnce(Response.json({ success: true, result: { uuid: d1Id, name: 'sample-d1' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: { id, title: 'sample-kv' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: {
        name: worker.name + '-captcha', sitekey: siteKey, created_on: worker.createdOn,
      } }));
    vi.stubGlobal('fetch', mock);
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).rejects.toThrow(/unverified or ambiguous Turnstile/);
    expect(mock).not.toHaveBeenCalled();
    value.resources.at(-1)!.metadata!.turnstileWorkerId = worker.id;
    await expect(verifySelfDestructStorage(value, account, cloudflareDeployDestroy(account, 'test-token'))).resolves.toMatchObject({
      turnstile: { name: worker.name + '-captcha', siteKey, createdOn: worker.createdOn, workerId: worker.id },
    });
    expect(mock.mock.calls[3][0]).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/challenges/widgets/${siteKey}`);
    expect(mock.mock.calls.every(args => (args[1].method ?? 'GET') === 'GET')).toBe(true);
  });
});
