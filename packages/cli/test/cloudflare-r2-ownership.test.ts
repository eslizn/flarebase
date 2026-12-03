import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { r2Management } from '@flarebase/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _internals as deploy } from '../src/commands/deploy.js';
import { _internals as destroy } from '../src/commands/destroy.js';
import { finalizeR2Ownership, ownedR2Records, planR2Bindings, provisionR2Ownership, r2Generation } from '../src/lib/cloudflare-r2-ownership.js';
import {
  normalizeCloudflareDeployManifest, readCloudflareDeployManifest, writeCloudflareDeployManifest, type CloudflareDeployManifest,
} from '../src/lib/cloudflare-deploy-manifest.js';

const target = { accountId: 'a'.repeat(32), workerName: 'lean-r2-worker' };
const name = 'lean-r2-storage';
const time = '2026-12-02T10:11:12.234567891Z';
const replacement = '2026-12-02T10:11:12.234567892Z';
const bucket = { binding: 'STORAGE', name, jurisdiction: 'eu' as const };
const token = () => 'test-token';
const url = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/r2/buckets`;
const endpoint = url + '/' + name;
const proof = { name, jurisdiction: bucket.jurisdiction, creationDate: time };
let dir: string;
const state = () => join(dir, '.flarebase');
const journals = () => readdirSync(state()).filter(key => key.endsWith('.pending.json'));
const readPending = () => JSON.parse(readFileSync(join(state(), journals()[0]), 'utf8'));
const success = (result: unknown) => Response.json({ success: true, result });
const failure = (status: number, code: number) => Response.json({ success: false, errors: [{ code }] }, { status });
const remote = (created = time, jurisdiction = 'eu') => success({ name, jurisdiction, creation_date: created });
const job = (status: string) => success({ id: '77ab-job', jobType: 'prefixDelete', prefixDelete: { prefix: '' }, status });
const manifest = (resources: CloudflareDeployManifest['resources']): CloudflareDeployManifest => ({
  version: 2, accountId: target.accountId, worker: { name: target.workerName, url: '' }, resources,
  deployedAt: '2026-12-02T10:11:12.234Z',
});
const lookupThenCreate = () => vi.fn().mockResolvedValueOnce(failure(404, 10006)).mockResolvedValueOnce(remote());

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'flarebase-r2-owner-')); mkdirSync(state()); });
afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

describe('R2 deployment ownership', () => {
  it('plans the actual root Wrangler bindings and rejects other regions, duplicates, and binding overrides', async () => {
    const wrangler = join(dir, 'wrangler.toml');
    writeFileSync(wrangler, `name = "${target.workerName}"\naccount_id = "${target.accountId}"\n`
      + `[[r2_buckets]]\nbinding = "STORAGE"\nbucket_name = "${name}"\njurisdiction = "eu"\n`);
    expect((await deploy.assertLeanCoreWranglerStorage(wrangler, { ...target, r2: [bucket] })).r2).toEqual([bucket]);
    await expect(deploy.assertLeanCoreWranglerStorage(wrangler, {
      ...target, r2: [{ ...bucket, jurisdiction: 'default' }],
    })).rejects.toThrow(/does not match the verified R2/);
    for (const entry of [
      { binding: 'STORAGE', bucket_name: '../unrelated' },
      { binding: 'STORAGE', bucket_name: name, jurisdiction: 'other' },
      { binding: 'STORAGE', bucket_name: name, preview_bucket_name: 'unrelated' },
    ]) expect(() => planR2Bindings([entry])).toThrow(/requires a valid bucket name/);
    expect(() => planR2Bindings([{ binding: 'A', bucket_name: name }, { binding: 'B', bucket_name: name }]))
      .toThrow(/must be unique/);
    writeFileSync(wrangler, `[[env.qa.r2_buckets]]\nbinding = "OTHER"\nbucket_name = "${name}"\n`);
    await expect(deploy.assertLeanCoreWranglerStorage(wrangler)).rejects.toThrow(/root \[\[r2_buckets\]\]/);
  });

  it('writes the intent before creation and retains the exact Cloudflare generation until a matching manifest is durable', async () => {
    const mock = vi.fn()
      .mockResolvedValueOnce(failure(404, 10006))
      .mockImplementationOnce(async () => {
        expect(readPending()).toEqual({ ...bucket, ...target, version: 1, state: 'creating' });
        if (process.platform !== 'win32') expect(lstatSync(join(state(), journals()[0])).mode & 0o777).toBe(0o600);
        return remote();
      });
    vi.stubGlobal('fetch', mock);
    const records = await provisionR2Ownership(dir, target, [bucket], null, token);
    expect(mock.mock.calls.map(([address, init]) => [address, init.method, init.headers['cf-r2-jurisdiction'], init.redirect]))
      .toEqual([[endpoint, 'GET', 'eu', 'error'], [url, 'POST', 'eu', 'error']]);
    expect(JSON.parse(mock.mock.calls[1][1].body)).toEqual({ name });
    expect(readPending()).toMatchObject({ state: 'pending', creationDate: time });
    expect(r2Generation(records[0])).toEqual(proof);
    expect(() => finalizeR2Ownership(dir, target, records)).toThrow(/matching manifest/);

    const retry = vi.fn().mockResolvedValueOnce(remote(replacement)).mockResolvedValueOnce(remote()).mockResolvedValueOnce(remote());
    vi.stubGlobal('fetch', retry);
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).rejects.toThrow(/bucket generation/);
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).resolves.toEqual(records);
    writeCloudflareDeployManifest(dir, manifest(records));
    finalizeR2Ownership(dir, target, records);
    expect(journals()).toEqual([]);
    await expect(provisionR2Ownership(dir, target, [bucket], readCloudflareDeployManifest(dir), token)).resolves.toEqual(records);
    expect(retry.mock.calls.every(args => args[1].method === 'GET')).toBe(true);
  });

  it('never claims existing buckets by name, including conflicts that race with the create', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(404, 10006))
      .mockResolvedValueOnce(failure(409, 10073));
    vi.stubGlobal('fetch', mock);
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).rejects.toThrow(/exists without ownership proof/);
    expect(journals()).toEqual([]);
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).rejects.toThrow(/could not be confirmed/);
    expect(readPending()).toMatchObject({ state: 'creating' });
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).rejects.toThrow(/create result is unknown/);
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it.each([[404, 10000], [403, 10003], [503, 10043]])('fails closed on ambiguous absence or access failure (%s/%s)', async (status, code) => {
    const mock = vi.fn().mockResolvedValueOnce(failure(status, code));
    vi.stubGlobal('fetch', mock);
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).rejects.toThrow(/did not confirm/);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(journals()).toEqual([]);
  });

  it('rejects a missing birth time in the creation response rather than trying to claim the current bucket by name', async () => {
    const mock = vi.fn().mockResolvedValueOnce(failure(404, 10006)).mockResolvedValueOnce(success({ name, jurisdiction: 'eu' }));
    vi.stubGlobal('fetch', mock);
    await expect(provisionR2Ownership(dir, target, [bucket], null, token)).rejects.toThrow(/could not be confirmed/);
    expect(readPending()).toMatchObject({ state: 'creating' });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('rejects changed account, Worker, region, and dropping a pending binding', async () => {
    vi.stubGlobal('fetch', lookupThenCreate());
    await provisionR2Ownership(dir, target, [bucket], null, token);
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    await expect(provisionR2Ownership(dir, { ...target, accountId: 'c'.repeat(32) }, [bucket], null, token))
      .rejects.toThrow(/does not match/);
    await expect(provisionR2Ownership(dir, { ...target, workerName: 'other-worker' }, [bucket], null, token))
      .rejects.toThrow(/does not match/);
    await expect(provisionR2Ownership(dir, target, [{ ...bucket, jurisdiction: 'default' }], null, token))
      .rejects.toThrow(/does not match/);
    await expect(provisionR2Ownership(dir, target, [], null, token)).rejects.toThrow(/unfinished R2 create/);
    expect(mock).not.toHaveBeenCalled();
  });

  it('does not infer any delete authority from Wrangler, an old manifest, or a newly pointed binding', async () => {
    vi.stubGlobal('fetch', lookupThenCreate());
    const [record] = await provisionR2Ownership(dir, target, [bucket], null, token);
    const legacy = { ...record, metadata: undefined };
    expect(() => ownedR2Records(manifest([legacy]), target)).toThrow(/unverified/);
    expect(destroy.listOwnedDestroyResources(manifest([legacy]))).toEqual([]);
    expect(destroy.listOwnedDestroyResources(manifest([record]))).toEqual([record]);
    expect(normalizeCloudflareDeployManifest(manifest([{ ...record, metadata: { r2Ownership: 'lean-core-v1' } }]))).toBeNull();
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    await expect(provisionR2Ownership(dir, target, [{ ...bucket, name: 'another-bucket' }], manifest([record]), token))
      .rejects.toThrow(/cannot rename or repoint/i);
    expect(mock).not.toHaveBeenCalled();
  });
});

describe('R2 destroy API', () => {
  const deleteOwned = (purge = false) => r2Management(target.accountId, token()).deleteOwned(proof, purge);

  it('never deletes a same-name replacement or a bucket in another jurisdiction', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote(replacement)).mockResolvedValueOnce(remote(time, 'us'));
    vi.stubGlobal('fetch', mock);
    await expect(deleteOwned(true)).rejects.toThrow(/bucket generation/);
    await expect(deleteOwned(true)).rejects.toThrow(/jurisdiction/);
    expect(mock.mock.calls.map(args => args[1].method)).toEqual(['GET', 'GET']);
  });

  it('is idempotent for a missing recorded bucket, and always verifies before deleting an empty one', async () => {
    const mock = vi.fn().mockResolvedValueOnce(failure(404, 10006)).mockResolvedValueOnce(remote()).mockResolvedValueOnce(success({}));
    vi.stubGlobal('fetch', mock);
    await deleteOwned();
    await deleteOwned();
    expect(mock.mock.calls.map(([address, init]) => [address, init.method, init.headers['cf-r2-jurisdiction']])).toEqual([
      [endpoint, 'GET', 'eu'], [endpoint, 'GET', 'eu'], [endpoint, 'DELETE', 'eu'],
    ]);
  });

  it('does not empty a non-empty bucket without an explicit purge', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(409, 10008));
    vi.stubGlobal('fetch', mock);
    await expect(deleteOwned()).rejects.toThrow(/explicitly allow the storage purge/);
    expect(mock.mock.calls.map(args => args[1].method)).toEqual(['GET', 'DELETE']);
  });

  it('uses a bucket-scoped empty job and re-verifies after the job before retrying delete', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(409, 10008))
      .mockResolvedValueOnce(success({ jobs: [] })).mockResolvedValueOnce(success({ jobs: [] }))
      .mockResolvedValueOnce(remote()).mockResolvedValueOnce(job('COMPLETED'))
      .mockResolvedValueOnce(remote()).mockResolvedValueOnce(success({}));
    vi.stubGlobal('fetch', mock);
    await deleteOwned(true);
    expect(mock.mock.calls.map(([address, init]) => [address, init.method])).toEqual([
      [endpoint, 'GET'], [endpoint, 'DELETE'],
      [endpoint + '/jobs?jobType=prefixDelete&status=ENQUEUED&maxKeys=1', 'GET'],
      [endpoint + '/jobs?jobType=prefixDelete&status=RUNNING&maxKeys=1', 'GET'],
      [endpoint, 'GET'], [endpoint + '/jobs', 'POST'], [endpoint, 'GET'], [endpoint, 'DELETE'],
    ]);
    expect(JSON.parse(mock.mock.calls[5][1].body)).toEqual({ jobType: 'prefixDelete', prefix: '' });
    expect(mock.mock.calls[5][1].headers).toMatchObject({ 'cf-r2-data-catalog-check': 'true', 'cf-r2-jurisdiction': 'eu' });
  });

  it('stops immediately for queued jobs and never starts a refresh purge over an already active job', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(409, 10008))
      .mockResolvedValueOnce(success({ jobs: [] })).mockResolvedValueOnce(success({ jobs: [] }))
      .mockResolvedValueOnce(remote()).mockResolvedValueOnce(job('ENQUEUED'))
      .mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(409, 10008))
      .mockResolvedValueOnce(success({ jobs: [{ id: '77ab-job' }] }));
    vi.stubGlobal('fetch', mock);
    await expect(deleteOwned(true)).rejects.toThrow(/job 77ab-job was started/);
    await expect(deleteOwned(true)).rejects.toThrow(/job is already active/);
    expect(mock.mock.calls.filter(args => args[1].method === 'POST')).toHaveLength(1);
    expect(mock.mock.calls.filter(args => args[1].method === 'DELETE')).toHaveLength(2);
  });

  it('rechecks generation before purging or deleting a bucket after other requests have intervened', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(409, 10008))
      .mockResolvedValueOnce(success({ jobs: [] })).mockResolvedValueOnce(success({ jobs: [] }))
      .mockResolvedValueOnce(remote(replacement));
    vi.stubGlobal('fetch', mock);
    await expect(deleteOwned(true)).rejects.toThrow(/bucket generation/);
    expect(mock.mock.calls.some(args => args[1].method === 'POST')).toBe(false);
  });

  it('does not delete a same-name replacement even when the verified emptying job completed', async () => {
    const mock = vi.fn().mockResolvedValueOnce(remote()).mockResolvedValueOnce(failure(409, 10008))
      .mockResolvedValueOnce(success({ jobs: [] })).mockResolvedValueOnce(success({ jobs: [] }))
      .mockResolvedValueOnce(remote()).mockResolvedValueOnce(job('COMPLETED'))
      .mockResolvedValueOnce(remote(replacement));
    vi.stubGlobal('fetch', mock);
    await expect(deleteOwned(true)).rejects.toThrow(/bucket generation/);
    expect(mock.mock.calls.filter(args => args[1].method === 'DELETE')).toHaveLength(1);
  });
});
