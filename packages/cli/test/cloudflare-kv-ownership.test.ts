import { bindCloudflareDeploy } from '../src/lib/bind-cloudflare-deploy.js';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _internals as deploy } from '../src/commands/deploy.js';
import { _internals as destroy } from '../src/commands/destroy.js';
import { generateTempWranglerToml } from '../src/lib/deploy-shared.js';
import {
  ensureKvOwnership, finalizeKvOwnership, ownedKvRecords, planKvBindings,
} from '../src/lib/cloudflare-kv-ownership.js';
import { readCloudflareDeployManifest, writeCloudflareDeployManifest, type CloudflareDeployManifest } from '../src/lib/cloudflare-deploy-manifest.js';
import { buildManagedWorkerResourceName } from '../src/lib/managed-resource-names.js';

const target = { accountId: 'a'.repeat(32), workerName: 'kv-worker' };
const internalId = '1'.repeat(32);
const externalId = '2'.repeat(32);
const extraId = '3'.repeat(32);
const title = buildManagedWorkerResourceName(target.workerName, 'kv', 'KV');
const extraTitle = buildManagedWorkerResourceName(target.workerName, 'kv', 'KV_EXTRA');
let dir: string;
const stateDir = () => join(dir, '.flarebase');
const journals = () => existsSync(stateDir()) ? readdirSync(stateDir()).filter(key => key.includes('.pending.json')) : [];
const readStates = () => journals().map(path => JSON.parse(readFileSync(join(stateDir(), path), 'utf8')));
const plan = () => planKvBindings(undefined);
const remote = () => ({
  projectDir: dir, target, manifest: null as CloudflareDeployManifest | null, plan: plan(),
  list: vi.fn<() => Array<{ title: string; id: string }>>(() => []), create: vi.fn<(name: string) => string>(() => internalId),
});
const manifest = (resources: CloudflareDeployManifest['resources']): CloudflareDeployManifest => ({
  version: 2, deployedAt: '2026-12-02T00:00:00.000Z', accountId: target.accountId,
  worker: { name: target.workerName, url: '' }, resources,
});

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'flarebase-kv-owner-')); });
afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

describe('Lean Core KV binding and ownership', () => {
  it('uses a declared KV title and refuses to retitle an owned namespace', () => {
    const planned = planKvBindings({ primary: { binding: 'KV', title: 'clicker' } });
    expect(planned.managed).toEqual([{ name: 'internal', binding: 'KV', title: 'clicker' }]);
    const created = ensureKvOwnership({ ...remote(), plan: planned });
    expect(created[0]?.metadata.resourceName).toBe('clicker');
    const renamed = { ...remote(), manifest: manifest(created), plan: plan() };
    expect(() => ensureKvOwnership(renamed)).toThrow(/cannot be changed in place/);
    expect(renamed.list).not.toHaveBeenCalled();
  });

  it('classifies explicit external IDs as bind-only, preserving internal and app-managed logical bindings', () => {
    const config = { internal: { binding: 'APP_CACHE' }, external: { binding: 'USER_KV' }, rules: { binding: 'KV' } };
    expect(planKvBindings(config, [{ binding: 'KV', id: 'local' }, { binding: 'USER_KV', id: externalId }])).toEqual({
      managed: [{ name: 'internal', binding: 'KV' }, { name: 'internal', binding: 'APP_CACHE' }],
      external: [{ binding: 'USER_KV', id: externalId }],
    });
    expect(() => planKvBindings(config, [{ binding: 'KV', id: externalId }])).toThrow(/internal KV binding is CLI-managed/);
    expect(() => planKvBindings(config, [{ binding: 'USER_KV', id: externalId }, { binding: 'USER_KV', id: externalId }]))
      .toThrow(/unique, valid binding/);
    expect(() => planKvBindings({ first: { binding: 'APP' }, second: { binding: 'APP' } })).toThrow(/unique/);
  });

  it('creates the managed namespace only, keeps the source unchanged, verifies the external ID and generates exact effective bindings', async () => {
    const file = join(dir, 'wrangler.toml');
    const source = `name = "${target.workerName}"\naccount_id = "${target.accountId}"\n`
      + `[[kv_namespaces]]\nbinding = "KV"\nid = "local"\n[[kv_namespaces]]\nbinding = "USER_KV"\nid = "${externalId}"\n`;
    writeFileSync(file, source);
    const planned = planKvBindings({ manual: { binding: 'USER_KV' } }, (await deploy.assertLeanCoreWranglerStorage(file, target)).kv);
    const runner = vi.fn((args: string[], context: { accountId?: string }) => {
      expect(context.accountId).toBe(target.accountId);
      if (args[3] === 'list') {
        expect(args).toEqual(['wrangler', 'kv', 'namespace', 'list', '--config', file]);
        return JSON.stringify([{ title: 'hand-created', id: externalId }]);
      }
      expect(args).toEqual(['wrangler', 'kv', 'namespace', 'create', title, '--no-update-config', '--config', file]);
      expect(readStates()).toEqual([{ ...target, binding: 'KV', title, version: 1, state: 'creating' }]);
      if (process.platform !== 'win32') expect(statSync(join(stateDir(), journals()[0])).mode & 0o777).toBe(0o600);
      return `id = "${internalId}"`;
    });
    const created = deploy.provisionKvNamespaces(planned, dir, target, null, runner);
    expect(created.map(({ id }) => id)).toEqual([internalId]);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(readStates()[0]).toMatchObject({ state: 'pending', id: internalId });

    const generated = generateTempWranglerToml(file, { bindings: created, triggerMode: 'preserve' });
    expect(generated).not.toBeNull();
    const effective = { ...target, kv: [...created, ...planned.external] };
    expect((await deploy.assertLeanCoreWranglerStorage(generated!, effective)).kv).toHaveLength(2);
    await expect(deploy.assertLeanCoreWranglerStorage(generated!, {
      ...effective, kv: [{ binding: 'KV', id: extraId }, ...planned.external],
    })).rejects.toThrow(/does not match the verified KV bindings/);
    expect(readFileSync(file, 'utf8')).toEqual(source);
  });

  it('survives partial provisioning and only finalizes once a matching durable manifest is written', () => {
    const first = { ...remote(), plan: planKvBindings({ extra: { binding: 'KV_EXTRA' } }) };
    first.list.mockReturnValue([{ title: extraTitle, id: extraId }]);
    expect(() => ensureKvOwnership(first)).toThrow(/without ownership proof/);
    expect(first.create).not.toHaveBeenCalled();
    first.list.mockReturnValue([]);
    first.create.mockImplementation(namespace => namespace === title ? internalId : extraId);
    const records = ensureKvOwnership(first);
    const retry = { ...remote(), plan: first.plan };
    retry.list.mockReturnValue([{ title, id: internalId }, { title: extraTitle, id: extraId }]);
    expect(ensureKvOwnership(retry)).toEqual(records);
    expect(retry.create).not.toHaveBeenCalled();
    expect(() => finalizeKvOwnership(dir, target, records)).toThrow(/matching manifest/);
    expect(journals()).toHaveLength(2);
    writeCloudflareDeployManifest(dir, manifest(records));
    finalizeKvOwnership(dir, target, records);
    expect(journals()).toEqual([]);
    retry.manifest = readCloudflareDeployManifest(dir);
    expect(ensureKvOwnership(retry)).toEqual(records);
  });

  it('retains the first ID and stops on a later create failure without inferring ownership for a known old ID', () => {
    const first = { ...remote(), plan: planKvBindings({ extra: { binding: 'KV_EXTRA' } }) };
    first.list.mockReturnValue([{ id: externalId, title: 'external' }]);
    first.create.mockImplementation(namespace => namespace === title ? internalId : externalId);
    expect(() => ensureKvOwnership(first)).toThrow(/ownership recording could not be confirmed/);
    expect(readStates()).toEqual(expect.arrayContaining([
      expect.objectContaining({ binding: 'KV', state: 'pending', id: internalId }),
      expect.objectContaining({ binding: 'KV_EXTRA', state: 'creating' }),
    ]));
    const retry = { ...remote(), plan: first.plan };
    expect(() => ensureKvOwnership(retry)).toThrow(/previous KV creation result is unknown for 'KV_EXTRA'/);
    expect(retry.list).not.toHaveBeenCalled();
    expect(retry.create).not.toHaveBeenCalled();
  });

  it.each(['{"malformed":true}', undefined])('fails closed if the namespace list cannot be verified (%s)', output => {
    const runner = vi.fn(() => {
      if (output === undefined) throw new Error('synthetic denied request');
      return output;
    });
    expect(() => deploy.provisionKvNamespaces(plan(), dir, target, null, runner)).toThrow(/cannot verify the existing KV namespace list/i);
    expect(journals()).toEqual([]);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it.each(['missing ID', 'timeout'])('retains creation intent and never retries an unknown result (%s)', failure => {
    const runner = vi.fn((args: string[]) => {
      if (args.includes('list')) return '[]';
      if (failure === 'timeout') throw new Error(failure);
      return 'Worker KV creation returned no binding snippet';
    });
    expect(() => deploy.provisionKvNamespaces(plan(), dir, target, null, runner)).toThrow(/ownership recording could not be confirmed/);
    expect(readStates()[0]).toMatchObject({ state: 'creating' });
    expect(() => deploy.provisionKvNamespaces(plan(), dir, target, null, runner)).toThrow(/previous KV creation result is unknown/);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('serializes concurrent first creates by claiming the binding journal exclusively', () => {
    const concurrent = remote();
    concurrent.list.mockImplementation(() => {
      ensureKvOwnership(remote());
      return [];
    });
    expect(() => ensureKvOwnership(concurrent)).toThrow(/another deploy already recorded/i);
    expect(concurrent.create).not.toHaveBeenCalled();
    expect(readStates()[0]).toMatchObject({ state: 'pending', id: internalId });
  });

  it.each([
    [{ title, id: externalId }], [{ title: 'renamed', id: internalId }], [],
    [{ title, id: internalId }, { title, id: externalId }],
  ])('rejects stale or ambiguous ownership even with a known ID: %j', (...namespaces) => {
    ensureKvOwnership(remote());
    const retry = remote();
    retry.list.mockReturnValue(namespaces);
    expect(() => ensureKvOwnership(retry)).toThrow(/Cannot verify recorded KV/);
    expect(retry.create).not.toHaveBeenCalled();
  });

  it('does not resume across account, Worker or dropped binding, and never overwrites a corrupt record', () => {
    ensureKvOwnership({ ...remote(), plan: planKvBindings({ extra: { binding: 'KV_EXTRA' } }), create: n => n === title ? internalId : extraId });
    const candidate = { ...remote(), plan: planKvBindings({ extra: { binding: 'KV_EXTRA' } }) };
    expect(() => ensureKvOwnership({ ...candidate, target: { ...target, accountId: externalId } })).toThrow(/does not match/);
    expect(() => ensureKvOwnership({ ...candidate, target: { ...target, workerName: 'other-worker' } })).toThrow(/does not match/);
    expect(() => ensureKvOwnership({ ...candidate, plan: plan() })).toThrow(/no longer in the managed binding plan/);
    writeFileSync(join(stateDir(), journals()[0]), 'invalid; keep this file');
    expect(() => ensureKvOwnership(candidate)).toThrow(/ownership record is invalid/);
    expect(candidate.list).not.toHaveBeenCalled();
  });

  it('requires external namespaces to exist by ID and never treats a managed ID as external', () => {
    const planned = planKvBindings(undefined, [{ binding: 'ALIAS', id: internalId }]);
    const noExternal = { ...remote(), plan: planned };
    expect(() => ensureKvOwnership(noExternal)).toThrow(/Cannot verify external KV/);
    expect(noExternal.create).not.toHaveBeenCalled();
    const owned = ensureKvOwnership(remote());
    const conflict = { ...remote(), manifest: manifest(owned), plan: planned };
    conflict.list.mockReturnValue([{ title, id: internalId }]);
    expect(() => ensureKvOwnership(conflict)).toThrow(/Cannot reclassify an owned KV namespace/);
  });

  it('keeps only marked owned KV in destroy; legacy and externally declared IDs cannot become targets', () => {
    const owned = ensureKvOwnership(remote());
    const external = { type: 'kv_namespace' as const, name: 'ext', binding: 'EXTERNAL_KV', id: externalId, managed: false, source: 'manual' as const };
    const legacy = { ...owned[0], metadata: { resourceName: title } };
    const written = manifest([...owned, external]);
    expect(ownedKvRecords(written, target)).toEqual(owned);
    expect(() => ownedKvRecords(manifest([legacy]), target)).toThrow(/unverified/);
    expect(destroy.listOwnedDestroyResources(manifest([legacy]))).toEqual([]);
    expect(destroy.listOwnedDestroyResources(written)).toEqual(owned);
  });

  it('reads and deletes the exact account-scoped KV ID; mismatched identity cannot authorize deletion', async () => {
    const [record] = ensureKvOwnership(remote());
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true, result: { id: internalId, title: 'wrong' } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: { id: internalId, title } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const { kv } = bindCloudflareDeploy({ accountId: target.accountId, apiToken: 'test-token' });
    const identity = { id: record.id, name: record.metadata.resourceName };
    await expect(kv.verifyOwned(identity)).rejects.toThrow(/Cannot verify owned KV by ID and title/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await kv.verifyOwned(identity);
    await kv.deleteVerified(record.id);
    const url = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/storage/kv/namespaces/${internalId}`;
    expect(fetchMock.mock.calls.map(([targetUrl, opts]) => [targetUrl, opts.method ?? 'GET']))
      .toEqual([[url, 'GET'], [url, 'GET'], [url, 'DELETE']]);
    expect(fetchMock.mock.calls[2][1].redirect).toBe('error');
  });
});
