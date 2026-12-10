import { bindCloudflareDeploy } from '../src/lib/bind-cloudflare-deploy.js';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _internals as deploy } from '../src/commands/deploy.js';
import { _internals as destroy } from '../src/commands/destroy.js';
import {
  finalizeVectorizeOwnership, ownedVectorizeRecords, vectorIndexProof,
  planVectorizeBindings, provisionVectorizeOwnership,
} from '../src/lib/cloudflare-vectorize-ownership.js';
import {
  normalizeCloudflareDeployManifest, readCloudflareDeployManifest, writeCloudflareDeployManifest,
  type CloudflareDeployManifest,
} from '../src/lib/cloudflare-deploy-manifest.js';
import { generateTempWranglerToml } from '../src/lib/deploy-shared.js';
import { buildManagedWorkerResourceName } from '../src/lib/managed-resource-names.js';

const target = { accountId: 'a'.repeat(32), workerName: 'lean-vector-worker' };
const planned = { search: { binding: 'SEARCH', dimensions: 768, metric: 'cosine' } };
const id = buildManagedWorkerResourceName(target.workerName, 'vectorize', 'search');
const time = '2026-12-02T12:34:56.123456789Z';
const differentIncarnation = '2026-12-02T12:34:56.123456790Z';
const token = () => 'test-token';
const api = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/vectorize/v2/indexes`;
let dir: string;
const state = () => join(dir, '.flarebase');
const journals = () => readdirSync(state()).filter(name => name.endsWith('.pending.json'));
const journal = () => JSON.parse(readFileSync(join(state(), journals()[0]), 'utf8'));
const success = (result: unknown) => Response.json({ success: true, result });
const httpError = (status = 404) => Response.json({ success: false, errors: [{ code: 1234, message: 'synthetic' }] }, { status });
const manifest = (resources: CloudflareDeployManifest['resources']): CloudflareDeployManifest => ({
  version: 2, accountId: target.accountId, worker: { name: target.workerName, url: '' },
  deployedAt: '2026-12-02T12:34:56.123Z', resources,
});

function createRunner() {
  return vi.fn((url: string, opts: RequestInit) => {
    if (opts.method === 'GET' && url.endsWith('/external-search')) return success({ name: 'external-search' });
    if (opts.method === 'GET') return httpError();
    const req = JSON.parse(String(opts.body));
    return success({ name: req.name, description: req.description, config: req.config, created_on: time });
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'flarebase-vectorize-owner-'));
  mkdirSync(state());
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

describe('Lean Core Vectorize ownership', () => {
  it('creates a declared indexName and refuses to retarget the owned binding', async () => {
    const plan = planVectorizeBindings({ search: { ...planned.search, indexName: 'clicker-search' } });
    expect(plan.managed[0]?.indexName).toBe('clicker-search');
    vi.stubGlobal('fetch', createRunner());
    const [record] = await provisionVectorizeOwnership(dir, target, plan, null, token);
    expect(record?.id).toBe('clicker-search');
    writeCloudflareDeployManifest(dir, manifest([record!]));
    finalizeVectorizeOwnership(dir, target, [record!]);
    await expect(provisionVectorizeOwnership(dir, target, planVectorizeBindings(planned), manifest([record!]), token))
      .rejects.toThrow(/Cannot change the index/);
  });

  it('binds explicit external indexes, creates only managed indexes, and verifies the effective Wrangler config', async () => {
    const file = join(dir, 'wrangler.toml');
    const source = `name = "${target.workerName}"\naccount_id = "${target.accountId}"\n`
      + '[[vectorize]]\nbinding = "EXTERNAL"\nindex_name = "external-search"\n';
    writeFileSync(file, source);
    const raw = await deploy.assertLeanCoreWranglerStorage(file, target);
    const plan = planVectorizeBindings({ ...planned, external: { binding: 'EXTERNAL' } }, raw.vectorize);
    const runner = createRunner();
    const original = runner.getMockImplementation()!;
    runner.mockImplementation((url, opts) => {
      if (opts.method === 'POST') {
        expect(journal()).toMatchObject({
          ...target, binding: 'SEARCH', indexName: id, state: 'creating', ownershipTag: JSON.parse(String(opts.body)).description,
        });
        if (process.platform !== 'win32') expect(lstatSync(join(state(), journals()[0])).mode & 0o777).toBe(0o600);
      }
      return original(url, opts);
    });
    vi.stubGlobal('fetch', runner);
    const records = await provisionVectorizeOwnership(dir, target, plan, null, token);
    expect(runner.mock.calls.map(([url, opts]) => [url, opts.method])).toEqual([
      [api + '/external-search', 'GET'], [api + '/' + id, 'GET'], [api, 'POST'],
    ]);
    expect(records).toEqual([expect.objectContaining({
      id, binding: 'SEARCH', source: 'created', managed: true,
      metadata: expect.objectContaining({ vectorizeCreatedOn: time, vectorizeOwnership: 'lean-core-v1' }),
    })]);
    expect(journal()).toMatchObject({ state: 'pending', createdOn: time });

    const edited = generateTempWranglerToml(file, { bindings: records, triggerMode: 'preserve' });
    expect(edited).not.toBeNull();
    const expected = [{ binding: 'SEARCH', indexName: id }, ...plan.external];
    const result = await deploy.assertLeanCoreWranglerStorage(edited!, { ...target, vectorize: expected });
    expect(result.vectorize).toHaveLength(2);
    await expect(deploy.assertLeanCoreWranglerStorage(edited!, {
      ...target, vectorize: [{ binding: 'SEARCH', indexName: 'another' }, ...plan.external],
    })).rejects.toThrow(/does not match the verified Vectorize/);
    expect(readFileSync(file, 'utf8')).toBe(source);
  });

  it('rejects missing, unsafe and duplicate binding declarations before remote calls', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(() => planVectorizeBindings({ search: { binding: '' } })).toThrow(/unique, valid binding/);
    expect(() => planVectorizeBindings({ search: { dimensions: 1537 } })).toThrow(/dimensions/);
    expect(() => planVectorizeBindings(undefined, [{ binding: 'EXTERNAL', index_name: '../blocked' }])).toThrow(/valid index_name/);
    expect(() => planVectorizeBindings(undefined, [
      { binding: 'X', index_name: 'known' }, { binding: 'X', index_name: 'other' },
    ])).toThrow(/unique binding/);
    const file = join(dir, 'wrangler.toml');
    writeFileSync(file, '[[env.qa.vectorize]]\nbinding = "VEC"\nindex_name = "external-search"\n');
    await expect(deploy.assertLeanCoreWranglerStorage(file)).rejects.toThrow(/root \[\[vectorize\]\]/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a same-name index before issuing any creates, even when remote shape matches', async () => {
    const request = vi.fn().mockResolvedValue(success({ name: id, created_on: time, config: { dimensions: 768, metric: 'cosine' } }));
    vi.stubGlobal('fetch', request);
    await expect(provisionVectorizeOwnership(dir, target, planVectorizeBindings(planned), null, token))
      .rejects.toThrow(/exists without ownership proof/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].method).toBe('GET');
    expect(journals()).toEqual([]);
  });

  it.each([401, 403, 502])('does not create if the scoped lookup failed with HTTP %s', async status => {
    const request = vi.fn().mockResolvedValue(httpError(status));
    vi.stubGlobal('fetch', request);
    await expect(provisionVectorizeOwnership(dir, target, planVectorizeBindings(planned), null, token))
      .rejects.toThrow(new RegExp('HTTP ' + status));
    expect(request).toHaveBeenCalledTimes(1);
    expect(journals()).toEqual([]);
  });

  it('does not provision anything when an explicit external index is missing', async () => {
    const plan = planVectorizeBindings(planned, [{ binding: 'EXT', index_name: 'missing-index' }]);
    const request = vi.fn().mockResolvedValueOnce(httpError());
    vi.stubGlobal('fetch', request);
    await expect(provisionVectorizeOwnership(dir, target, plan, null, token)).rejects.toThrow(/Cannot verify external/);
    expect(journals()).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe(api + '/missing-index');
  });

  it('serializes first creation after two concurrent absence checks', async () => {
    const plan = planVectorizeBindings(planned);
    let continueFirst!: (response: Response) => void;
    const firstLookup = new Promise<Response>(resolve => { continueFirst = resolve; });
    const mock = vi.fn<(url: string, opts: RequestInit) => Response | Promise<Response>>(createRunner())
      .mockImplementationOnce(() => firstLookup);
    vi.stubGlobal('fetch', mock);
    const first = provisionVectorizeOwnership(dir, target, plan, null, token);
    const second = await provisionVectorizeOwnership(dir, target, plan, null, token);
    continueFirst(httpError());
    await expect(first).rejects.toThrow(/another deploy already recorded/i);
    expect(mock.mock.calls.filter(args => args[1].method === 'POST')).toHaveLength(1);
    expect(journal()).toMatchObject({ state: 'pending', createdOn: second[0].metadata.vectorizeCreatedOn });
  });

  it('keeps creation intent when the create envelope lacks a timestamp or network status is unknown', async () => {
    const plan = planVectorizeBindings(planned);
    const fetchMock = vi.fn().mockResolvedValueOnce(httpError()).mockResolvedValueOnce(success({ name: id }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(provisionVectorizeOwnership(dir, target, plan, null, token)).rejects.toThrow(/could not be confirmed/);
    expect(journal()).toMatchObject({ state: 'creating' });
    await expect(provisionVectorizeOwnership(dir, target, plan, null, token)).rejects.toThrow(/previous Vectorize create result is unknown/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reuses only the pending generation; completed manifest clears pending ownership without losing timestamp precision', async () => {
    const plan = planVectorizeBindings(planned);
    vi.stubGlobal('fetch', createRunner());
    const records = await provisionVectorizeOwnership(dir, target, plan, null, token);
    const tag = records[0].metadata.vectorizeOwnershipTag;
    const details = (created_on: string, description = tag, dimensions = 768) =>
      success({ name: id, created_on, description, config: { dimensions, metric: 'cosine' } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(details(differentIncarnation))
      .mockResolvedValueOnce(details(time, 'edited'))
      .mockResolvedValueOnce(details(time, tag, 1536))
      .mockResolvedValueOnce(details(time))
      .mockResolvedValueOnce(details(time));
    vi.stubGlobal('fetch', fetchMock);
    for (let i = 0; i < 3; i++) {
      await expect(provisionVectorizeOwnership(dir, target, plan, null, token)).rejects.toThrow(/recorded Vectorize index identity/);
    }
    await expect(provisionVectorizeOwnership(dir, target, plan, null, token)).resolves.toEqual(records);
    expect(() => finalizeVectorizeOwnership(dir, target, records)).toThrow(/matching manifest/);
    writeCloudflareDeployManifest(dir, manifest(records));
    finalizeVectorizeOwnership(dir, target, records);
    expect(journals()).toEqual([]);
    await expect(provisionVectorizeOwnership(dir, target, plan, readCloudflareDeployManifest(dir), token)).resolves.toEqual(records);
    expect(fetchMock.mock.calls.every(args => args[1].method === 'GET')).toBe(true);
  });

  it('rejects ambiguous, mismatched, and symlinked pending state before consulting Cloudflare', async () => {
    const plan = planVectorizeBindings(planned);
    vi.stubGlobal('fetch', createRunner());
    await provisionVectorizeOwnership(dir, target, plan, null, token);
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    await expect(provisionVectorizeOwnership(dir, { ...target, workerName: 'other-worker' }, plan, null, token))
      .rejects.toThrow(/does not match the requested deployment/);
    await expect(provisionVectorizeOwnership(dir, target, planVectorizeBindings(undefined), null, token))
      .rejects.toThrow(/unfinished Vectorize create/);
    if (process.platform !== 'win32') {
      const path = join(state(), journals()[0]);
      const elsewhere = join(dir, 'elsewhere.json');
      writeFileSync(elsewhere, readFileSync(path));
      rmSync(path);
      symlinkSync(elsewhere, path);
      await expect(provisionVectorizeOwnership(dir, target, plan, null, token)).rejects.toThrow(/cannot read ownership file/i);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('does not allow an external alias for an already-owned deployment index', async () => {
    const plan = planVectorizeBindings(planned);
    vi.stubGlobal('fetch', createRunner());
    const records = await provisionVectorizeOwnership(dir, target, plan, null, token);
    writeCloudflareDeployManifest(dir, manifest(records));
    finalizeVectorizeOwnership(dir, target, records);
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const alias = planVectorizeBindings(undefined, [{ binding: 'EXTERNAL', index_name: id }]);
    await expect(provisionVectorizeOwnership(dir, target, alias, manifest(records), token)).rejects.toThrow(/cannot reclassify/i);
    expect(request).not.toHaveBeenCalled();
  });

  it('deletes only a proved generation and never reads an untracked binding as authority', async () => {
    vi.stubGlobal('fetch', createRunner());
    const [record] = await provisionVectorizeOwnership(dir, target, planVectorizeBindings(planned), null, token);
    const manual = { ...record, id: 'external-search', binding: 'EXTERNAL', managed: false, source: 'manual' as const, metadata: undefined };
    const unmarked = { ...record, metadata: undefined };
    const altered = { ...record, metadata: { vectorizeOwnership: 'lean-core-v1' } };
    expect(normalizeCloudflareDeployManifest(manifest([altered]))).toBeNull();
    expect(() => ownedVectorizeRecords(manifest([unmarked]), target)).toThrow(/unverified/);
    expect(destroy.listOwnedDestroyResources(manifest([manual, record, unmarked])))
      .toEqual([record]);
    const actual = (created_on: string) => success({ name: id, created_on, description: record.metadata.vectorizeOwnershipTag });
    const fetchMock = vi.fn().mockResolvedValueOnce(actual(differentIncarnation)).mockResolvedValueOnce(actual(time)).mockResolvedValueOnce(success({}));
    vi.stubGlobal('fetch', fetchMock);
    const { vectorIndex } = bindCloudflareDeploy({ accountId: target.accountId, apiToken: token() });
    const proof = vectorIndexProof(record);
    await expect(vectorIndex.deleteOwned(proof)).rejects.toThrow(/remote index generation/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vectorIndex.deleteOwned(proof);
    expect(fetchMock.mock.calls.map(([url, opts]) => [url, opts.method, opts.redirect])).toEqual([
      [api + '/' + id, 'GET', 'error'], [api + '/' + id, 'GET', 'error'], [api + '/' + id, 'DELETE', 'error'],
    ]);
  });
});
