import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _internals } from '../src/commands/deploy.js';
import { readCloudflareDeployManifest, writeCloudflareDeployManifest, type CloudflareDeployManifest } from '../src/lib/cloudflare-deploy-manifest.js';
import { buildManagedD1DatabaseName } from '../src/lib/managed-resource-names.js';
import {
  ensurePrimaryD1Ownership, finalizePrimaryD1Ownership, getPrimaryD1JournalPath, resolveCompletedPrimaryD1,
} from '../src/lib/primary-d1-ownership.js';

const target = { accountId: 'a'.repeat(32), workerName: 'sample-worker' };
const databaseName = buildManagedD1DatabaseName(target.workerName, 'primary');
const databaseId = '11111111-2222-4333-8444-555555555555';
const otherId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const serverDb = { name: databaseName, uuid: databaseId };
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'flarebase-primary-d1-owner-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const journal = () => JSON.parse(readFileSync(getPrimaryD1JournalPath(dir), 'utf8'));
const manifest = (resources: CloudflareDeployManifest['resources']): CloudflareDeployManifest => ({
  version: 2, deployedAt: '2026-11-30T00:00:00.000Z', accountId: target.accountId,
  worker: { name: target.workerName, url: '' }, resources,
});
const options = () => ({
  projectDir: dir, target, previousManifest: null as CloudflareDeployManifest | null,
  list: vi.fn(() => [] as Array<{ name: string; uuid: string }>),
  create: vi.fn(() => databaseId),
});

describe('Lean Core primary D1 ownership', () => {
  it('records the creation intent before invoking Wrangler, then records the returned ID before returning', () => {
    const runner = vi.fn((args: string[], context: { cwd: string; accountId?: string }) => {
      expect(context.accountId).toBe(target.accountId);
      expect(context.cwd).toBe(dir);
      if (args.includes('list')) {
        expect(args).toEqual(['wrangler', 'd1', 'list', '--json', '--config', join(dir, 'wrangler.toml')]);
        return '[]';
      }
      expect(args).toEqual(['wrangler', 'd1', 'create', databaseName, '--no-update-config', '--config', join(dir, 'wrangler.toml')]);
      expect(journal()).toEqual({
        version: 1, state: 'creating', ...target, databaseName,
      });
      if (process.platform !== 'win32') expect(statSync(getPrimaryD1JournalPath(dir)).mode & 0o777).toBe(0o600);
      return `database_id = "${databaseId}"`;
    });
    const record = _internals.provisionPrimaryD1(dir, target, null, runner);
    expect(journal()).toEqual({ version: 1, state: 'pending', ...target, databaseName, databaseId });
    expect(record).toMatchObject({ binding: 'DB', id: databaseId, source: 'created', managed: true,
      metadata: { primaryD1Ownership: 'lean-core-v1', resourceName: databaseName } });
  });

  it('does not start creation without a verified Wrangler list', () => {
    const runner = vi.fn(() => '{"error":"synthetic"}');
    expect(() => _internals.provisionPrimaryD1(dir, target, null, runner)).toThrow(/D1 database list shape/);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(existsSync(getPrimaryD1JournalPath(dir))).toBe(false);
  });

  it('keeps the pending record across later errors, verifies the same ID on retry and clears only after a written manifest', () => {
    const provision = options();
    const created = ensurePrimaryD1Ownership(provision);
    expect(() => finalizePrimaryD1Ownership(dir, target)).toThrow(/matching deploy manifest/);
    expect(journal().databaseId).toBe(databaseId);

    // Simulate a new CLI invocation after another deployment step failed.
    const retry = options();
    retry.list.mockReturnValue([serverDb]);
    expect(ensurePrimaryD1Ownership(retry)).toEqual(created);
    expect(retry.create).not.toHaveBeenCalled();
    writeCloudflareDeployManifest(dir, manifest([created]));
    finalizePrimaryD1Ownership(dir, target);
    expect(existsSync(getPrimaryD1JournalPath(dir))).toBe(false);

    retry.previousManifest = readCloudflareDeployManifest(dir);
    expect(ensurePrimaryD1Ownership(retry)).toEqual(created);
    expect(retry.create).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'remote timeout', failure: () => { throw new Error('network timeout'); } },
    { label: 'malformed success', failure: () => 'not-an-id' },
  ])('stops after $label without adopting even a later database with the expected name', ({ failure }) => {
    const first = options();
    first.create.mockImplementation(failure);
    expect(() => ensurePrimaryD1Ownership(first)).toThrow(/could not be confirmed/);
    expect(journal()).toMatchObject({ state: 'creating' });
    const retry = options();
    retry.list.mockReturnValue([serverDb]);
    expect(() => ensurePrimaryD1Ownership(retry)).toThrow(/create result is unknown/);
    expect(retry.list).not.toHaveBeenCalled();
    expect(retry.create).not.toHaveBeenCalled();
  });

  it('does not claim a preexisting empty database by name or create a competing database', () => {
    const provision = options();
    provision.list.mockReturnValue([serverDb]);
    expect(() => ensurePrimaryD1Ownership(provision)).toThrow(/already exists without ownership/);
    expect(provision.create).not.toHaveBeenCalled();
    expect(existsSync(getPrimaryD1JournalPath(dir))).toBe(false);
  });

  it('does not create a second database when the file was claimed by another process', () => {
    const provision = options();
    const path = getPrimaryD1JournalPath(dir);
    provision.list.mockImplementation(() => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'another process holds the journal');
      return [];
    });
    expect(() => ensurePrimaryD1Ownership(provision)).toThrow(/Another deploy/);
    expect(provision.create).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('another process holds the journal');
  });

  it.each([
    [{ name: databaseName, uuid: otherId }],
    [{ name: databaseName + '-renamed', uuid: databaseId }],
    [],
    [serverDb, { name: databaseName, uuid: otherId }],
  ])('declines to resume when remote identity differs: %j', (...databases) => {
    ensurePrimaryD1Ownership(options());
    const retry = options();
    retry.list.mockReturnValue(databases);
    expect(() => ensurePrimaryD1Ownership(retry)).toThrow(/could not be verified/);
    expect(retry.create).not.toHaveBeenCalled();
    expect(journal()).toMatchObject({ state: 'pending', databaseId });
  });

  it('rejects journal records from another account/Worker, corrupt files and symlinks before listing remotely', () => {
    ensurePrimaryD1Ownership(options());
    const retry = options();
    for (const wrong of [
      { ...target, accountId: 'b'.repeat(32) },
      { ...target, workerName: 'other-worker' },
    ]) {
      expect(() => ensurePrimaryD1Ownership({ ...retry, target: wrong })).toThrow(/different Cloudflare account or Worker/);
    }
    const path = getPrimaryD1JournalPath(dir);
    writeFileSync(path, 'invalid JSON');
    expect(() => ensurePrimaryD1Ownership(retry)).toThrow(/record is invalid/);
    if (process.platform !== 'win32') {
      rmSync(path);
      const other = join(dir, 'elsewhere.json');
      writeFileSync(other, 'unchanged');
      symlinkSync(other, path);
      expect(() => ensurePrimaryD1Ownership(retry)).toThrow(/record is invalid/);
      expect(readFileSync(other, 'utf8')).toBe('unchanged');
    }
    expect(retry.list).not.toHaveBeenCalled();
    expect(retry.create).not.toHaveBeenCalled();
  });

  it('creates the database_name declared in wrangler.toml', () => {
    writeFileSync(join(dir, 'wrangler.toml'), `name = "${target.workerName}"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "clicker"\ndatabase_id = "local"\n`);
    const runner = vi.fn((args: string[]) => {
      if (args.includes('list')) return '[]';
      expect(args).toContain('clicker');
      return `database_id = "${databaseId}"`;
    });
    const record = _internals.provisionPrimaryD1(dir, target, null, runner);
    expect(record.metadata.resourceName).toBe('clicker');
  });

  it('refuses to retarget an owned database when the declared name differs', () => {
    const owned = ensurePrimaryD1Ownership(options());
    writeCloudflareDeployManifest(dir, manifest([owned]));
    expect(() => resolveCompletedPrimaryD1(readCloudflareDeployManifest(dir), { ...target, databaseName: 'clicker' }))
      .toThrow(/cannot be changed in place/);
  });

  it('refuses an old completed manifest even when it lists a created DB, or a completed ID that conflicts with pending', () => {
    const oldRecord = {
      type: 'd1_database', binding: 'DB', name: 'primary', id: databaseId, managed: true, source: 'created',
      metadata: { resourceName: databaseName },
    } as const;
    expect(() => resolveCompletedPrimaryD1(manifest([oldRecord]), target)).toThrow(/no Lean Core primary DB ownership/);
    const current = ensurePrimaryD1Ownership(options());
    expect(() => ensurePrimaryD1Ownership({ ...options(), previousManifest: manifest([{ ...current, id: otherId }]) }))
      .toThrow(/record different IDs/);
  });

  const entry = (binding: string, id: string) =>
    `[[d1_databases]]
binding = "${binding}"
database_name = "${databaseName}"
database_id = "${id}"
`;
  const wrangler = (content: string) => {
    const path = join(dir, 'wrangler.toml');
    writeFileSync(path, content);
    return path;
  };

  it('refuses explicit D1 IDs, legacy bindings, quoted/inline equivalents and Hyperdrive before provisioning', async () => {
    const check = _internals.assertLeanCoreWranglerStorage;
    await expect(check(wrangler(entry('DB', 'local')))).resolves.toEqual({ kv: undefined, vectorize: undefined, r2: [] });
    for (const content of [
      entry('DB', databaseId),
      entry('DB_D1_SHARED', 'local'),
      entry('DB', 'local') + entry('DB', 'local'),
      entry('DB', 'local').replace('[[d1_databases]]', '[["d1_databases"]]'),
      entry('DB', databaseId).replace('[[d1_databases]]', "[['d1_databases']]"),
      entry('DB', 'local').replace('[[d1_databases]]', '[[env.production.d1_databases]]'),
      entry('DB', 'local') + 'preview_database_id = "' + otherId + '"',
      'd1_databases = []',
    ]) {
      await expect(check(wrangler(content))).rejects.toThrow(/does not adopt Wrangler D1/);
    }
    await expect(check(wrangler('[["hyperdrive"]]\nbinding = "LEGACY"\nid = "synthetic"\n')))
      .rejects.toThrow(/Hyperdrive bindings are not supported/);
  });

  it('requires the generated Worker config to use the same account, name and exact verified DB', async () => {
    const check = _internals.assertLeanCoreWranglerStorage;
    const expected = { ...target, id: databaseId, databaseName };
    const root = `name = "${target.workerName}"\naccount_id = "${target.accountId}"\n`;
    await expect(check(wrangler(root + entry('DB', databaseId)), expected)).resolves.toEqual({ kv: undefined, vectorize: undefined, r2: [] });
    await expect(check(wrangler(root + entry('DB', otherId)), expected)).rejects.toThrow(/does not adopt/);
    await expect(check(wrangler(root + entry('DB', databaseId)), { ...expected, accountId: 'b'.repeat(32) }))
      .rejects.toThrow(/does not match the selected Cloudflare account and Worker/);
    await expect(check(wrangler(root + entry('DB', databaseId)), { ...expected, databaseName: 'unrelated' }))
      .rejects.toThrow(/exactly the verified primary DB/);
  });
});
