import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerManagement } from '@flarebase/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureWorkerOwnership, finalizeWorkerOwnership, getWorkerJournalPath, requireWorkerOwnership, toWorkerOwnership,
} from '../src/lib/cloudflare-worker-ownership.js';
import {
  normalizeCloudflareDeployManifest, readCloudflareDeployManifest, writeCloudflareDeployManifest,
  type CloudflareDeployManifest,
} from '../src/lib/cloudflare-deploy-manifest.js';

const target = { accountId: 'a'.repeat(32), workerName: 'lean-worker' };
const token = 'test-token';
const proof = { name: target.workerName, id: 'b'.repeat(32), createdOn: '2026-12-02T01:02:03.123456789Z' };
const base = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/workers/workers`;
const endpoint = `${base}/${target.workerName}`;
const deployedOn = '2026-12-02T01:06:07.000Z';
let dir: string;
const journalPath = () => getWorkerJournalPath(dir);
const journal = () => JSON.parse(readFileSync(journalPath(), 'utf8'));
const missing = () => Response.json({ success: false, errors: [{ code: 10090 }] }, { status: 404 });
const response = (custom: Record<string, unknown> = {}) => Response.json({
  success: true, result: { id: proof.id, name: proof.name, created_on: proof.createdOn, tags: [], deployed_on: null, ...custom },
});
const manifest = (ownership = toWorkerOwnership(proof)): CloudflareDeployManifest => ({
  version: 2, accountId: target.accountId, deployedAt: '2026-12-02T01:00:00.000Z',
  worker: { name: proof.name, url: '', ownership }, resources: [],
});
const reserve = () => ensureWorkerOwnership(dir, target, null, token);
const createMock = () => vi.fn()
  .mockResolvedValueOnce(missing())
  .mockImplementationOnce(async (_url: string, init: RequestInit) => response({ tags: JSON.parse(String(init.body)).tags }));

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'flarebase-managed-worker-')); });
afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

describe('Worker reservation ownership', () => {
  it('persists intent before POST, then can resume on the already deployed Worker before any manifest exists', async () => {
    const mock = vi.fn().mockResolvedValueOnce(missing()).mockImplementationOnce(async (_: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body).toEqual({ name: proof.name, tags: [journal().tag] });
      expect(journal()).toMatchObject({ ...target, version: 1, state: 'creating' });
      if (process.platform !== 'win32') expect(lstatSync(journalPath()).mode & 0o777).toBe(0o600);
      return response({ tags: body.tags });
    });
    vi.stubGlobal('fetch', mock);
    await expect(reserve()).resolves.toEqual({ ...proof, deployed: false });
    expect(journal()).toMatchObject({ state: 'pending', ownership: toWorkerOwnership(proof) });
    expect(mock.mock.calls.map(([url, init]) => [url, init.method, init.redirect])).toEqual([
      [endpoint, 'GET', 'error'], [base, 'POST', 'error'],
    ]);

    const retry = vi.fn().mockResolvedValueOnce(response({ deployed_on: deployedOn }))
      .mockResolvedValueOnce(response());
    vi.stubGlobal('fetch', retry);
    await expect(reserve()).resolves.toEqual({ ...proof, deployed: true });
    expect(retry.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[endpoint, 'GET']]);
    expect(() => finalizeWorkerOwnership(dir, target, proof)).toThrow(/matching manifest/);
    writeCloudflareDeployManifest(dir, manifest());
    finalizeWorkerOwnership(dir, target, proof);
    expect(existsSync(journalPath())).toBe(false);
    await expect(ensureWorkerOwnership(dir, target, readCloudflareDeployManifest(dir), token)).resolves.toEqual({ ...proof, deployed: true });
  });

  it('never accepts name alone, nor a manifest with an old unmarked Worker', async () => {
    const mock = vi.fn().mockResolvedValueOnce(response());
    vi.stubGlobal('fetch', mock);
    await expect(reserve()).rejects.toThrow(/exists without ownership proof/);
    expect(existsSync(journalPath())).toBe(false);
    const unmarked = manifest();
    delete unmarked.worker.ownership;
    expect(() => requireWorkerOwnership(unmarked)).toThrow(/no verified Worker ownership/i);
    await expect(ensureWorkerOwnership(dir, target, unmarked, token)).rejects.toThrow(/no verified Worker ownership/i);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('recovers an interrupted create only when the exact pre-recorded reservation tag matches', async () => {
    const mock = vi.fn().mockResolvedValueOnce(missing()).mockRejectedValueOnce(new Error('lost response'));
    vi.stubGlobal('fetch', mock);
    await expect(reserve()).rejects.toThrow(/reservation was not confirmed/);
    expect(journal()).toMatchObject({ state: 'creating' });

    const retry = vi.fn().mockResolvedValueOnce(response({ tags: ['some-unrelated-tag'] }))
      .mockResolvedValueOnce(response({ tags: [journal().tag], deployed_on: deployedOn }));
    vi.stubGlobal('fetch', retry);
    await expect(reserve()).rejects.toThrow(/previous Worker reservation is unconfirmed/);
    expect(journal().state).toBe('creating');
    await expect(reserve()).resolves.toEqual({ ...proof, deployed: true });
    expect(journal()).toMatchObject({ state: 'pending', ownership: toWorkerOwnership(proof) });
    expect(retry.mock.calls.every(args => args[1].method === 'GET')).toBe(true);
  });

  it('rejects a broken response, auth failure and a missing proof without guessing absence', async () => {
    const mock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ success: true, result: null }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', mock);
    await expect(reserve()).rejects.toThrow(/HTTP 403/);
    await expect(reserve()).rejects.toThrow(/a valid immutable Worker identity/);
    await expect(reserve()).rejects.toThrow(/HTTP 404/);
    expect(existsSync(journalPath())).toBe(false);
    expect(mock.mock.calls.every(args => args[1].method === 'GET')).toBe(true);
  });

  it('rejects different account or Worker and fails closed on a symlinked journal', async () => {
    vi.stubGlobal('fetch', createMock());
    await reserve();
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    await expect(ensureWorkerOwnership(dir, { ...target, accountId: 'c'.repeat(32) }, null, token)).rejects.toThrow(/does not match/);
    await expect(ensureWorkerOwnership(dir, { ...target, workerName: 'another' }, null, token)).rejects.toThrow(/does not match/);
    if (process.platform !== 'win32') {
      const other = join(dir, 'other');
      writeFileSync(other, readFileSync(journalPath()));
      rmSync(journalPath());
      symlinkSync(other, journalPath());
      await expect(reserve()).rejects.toThrow(/cannot read ownership file/i);
    }
    expect(mock).not.toHaveBeenCalled();
  });

  it('does not finalize or resume a pending record when the name now maps to another ID or incarnation', async () => {
    vi.stubGlobal('fetch', createMock());
    await reserve();
    const mock = vi.fn().mockResolvedValueOnce(response({ id: 'c'.repeat(32) }))
      .mockResolvedValueOnce(response({ created_on: '2026-12-02T01:02:03.123456790Z' }));
    vi.stubGlobal('fetch', mock);
    await expect(reserve()).rejects.toThrow(/does not match the remote immutable ID/);
    await expect(reserve()).rejects.toThrow(/creation time/);
    writeCloudflareDeployManifest(dir, manifest({ ...toWorkerOwnership(proof), id: 'c'.repeat(32) }));
    expect(() => finalizeWorkerOwnership(dir, target, proof)).toThrow(/matching manifest/);
    expect(journal()).toMatchObject({ state: 'pending', ownership: toWorkerOwnership(proof) });
    expect(normalizeCloudflareDeployManifest(manifest({ ...toWorkerOwnership(proof), id: 'unsafe/path' }))).toBeNull();
  });

  it('deletes by immutable ID without forcing external references and does not delete renamed or replaced Workers', async () => {
    const mock = vi.fn().mockResolvedValueOnce(response({ id: 'd'.repeat(32) }))
      .mockResolvedValueOnce(missing()).mockResolvedValueOnce(response({ name: 'renamed-worker' }))
      .mockResolvedValueOnce(response()).mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing());
    vi.stubGlobal('fetch', mock);
    const workers = workerManagement(target.accountId, token);
    await expect(workers.deleteOwned(proof)).rejects.toThrow(/immutable ID/);
    await expect(workers.deleteOwned(proof)).rejects.toThrow(/immutable ID/);
    await workers.deleteOwned(proof);
    await workers.deleteOwned(proof);
    const byId = base + '/' + proof.id;
    expect(mock.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      [endpoint, 'GET'], [endpoint, 'GET'], [byId, 'GET'], [endpoint, 'GET'], [byId, 'DELETE'],
      [endpoint, 'GET'], [byId, 'GET'],
    ]);
  });
});
