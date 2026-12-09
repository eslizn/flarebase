import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  isR2BucketName, isR2CreationDate, isR2Jurisdiction,
  type R2BucketGeneration, type R2BucketTarget, type R2Jurisdiction,
} from '@flarebase/shared';
import {
  getCloudflareDeployManifestPath, readCloudflareDeployManifest, R2_OWNERSHIP_FORMAT,
  type CloudflareDeployManifest, type CloudflareResourceRecord,
} from './cloudflare-deploy-manifest.js';
import { bindCloudflareDeploy } from './bind-cloudflare-deploy.js';
import { readOwnershipJson, syncDirectory, writeExclusive, writePending } from './cloudflare-ownership-file.js';

type Target = { accountId: string; workerName: string };
export type R2Binding = R2BucketTarget & { binding: string };
type Identity = R2Binding & Target;
type Journal = Identity & { version: 1 } & ({ state: 'creating' } | { state: 'pending'; creationDate: string });
type OwnedR2 = CloudflareResourceRecord & {
  type: 'r2_bucket'; id: string; binding: string; managed: true; source: 'created';
  metadata: { r2Ownership: typeof R2_OWNERSHIP_FORMAT; r2CreationDate: string; jurisdiction: R2Jurisdiction };
};
const prefix = 'cloudflare-r2-';
const suffix = '.pending.json';
const bindingPattern = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const accountPattern = /^[a-f0-9]{32}$/i;
const workerPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function planR2Bindings(raw: unknown = []): R2Binding[] {
  if (!Array.isArray(raw)) throw new Error('Invalid R2 binding configuration.');
  const bindings: R2Binding[] = [];
  for (const entry of raw) {
    const jurisdiction = entry?.jurisdiction ?? 'default';
    if (!entry || typeof entry !== 'object' || typeof entry.binding !== 'string' || !bindingPattern.test(entry.binding)
      || !isR2BucketName(entry.bucket_name) || !isR2Jurisdiction(jurisdiction)
      || Object.keys(entry).some(key => !['binding', 'bucket_name', 'jurisdiction'].includes(key))) {
      throw new Error('Each R2 binding requires a valid bucket name and jurisdiction without preview or remote overrides.');
    }
    if (bindings.some(r => r.binding === entry.binding || r.name === entry.bucket_name)) {
      throw new Error('R2 bucket names and bindings must be unique within a deployment.');
    }
    bindings.push({ name: entry.bucket_name, binding: entry.binding, jurisdiction });
  }
  return bindings;
}

export function isOwnedR2(record: CloudflareResourceRecord): record is OwnedR2 {
  return record.type === 'r2_bucket' && isR2BucketName(record.id) && record.id === record.name
    && typeof record.binding === 'string' && bindingPattern.test(record.binding)
    && record.source === 'created' && record.managed === true
    && record.metadata?.legacyOwnershipUnverified !== true
    && record.metadata?.r2Ownership === R2_OWNERSHIP_FORMAT
    && isR2CreationDate(record.metadata.r2CreationDate) && isR2Jurisdiction(record.metadata.jurisdiction);
}

export function ownedR2Records(manifest: CloudflareDeployManifest | null, target: Target): OwnedR2[] {
  if (!manifest) return [];
  if (!accountPattern.test(target.accountId) || !workerPattern.test(target.workerName)
    || manifest.accountId.toLowerCase() !== target.accountId.toLowerCase() || manifest.worker.name !== target.workerName) {
    throw new Error('R2 manifest belongs to a different Cloudflare account or Worker.');
  }
  const records: OwnedR2[] = [];
  for (const record of manifest.resources.filter(resource => resource.type === 'r2_bucket')) {
    if (!isOwnedR2(record) || records.some(r => r.binding === record.binding || r.id === record.id)) {
      throw new Error('R2 manifest contains an unverified or ambiguous bucket. Existing buckets cannot be adopted.');
    }
    records.push(record);
  }
  return records;
}

export function r2Generation(record: OwnedR2): R2BucketGeneration {
  return { name: record.id, jurisdiction: record.metadata.jurisdiction, creationDate: record.metadata.r2CreationDate };
}

function journalPath(projectDir: string, binding: string): string {
  const key = createHash('sha256').update(binding).digest('hex');
  return join(projectDir, '.flarebase', `${prefix}${key}${suffix}`);
}

function stateDirectory(projectDir: string): string | null {
  const directory = join(projectDir, '.flarebase');
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error('R2 ownership requires a regular .flarebase directory.');
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function readJournal(path: string, identity: Identity): Journal | null {
  const data = readOwnershipJson(path);
  if (data === undefined) return null;
  const declared = data as Journal | null;
  if (!declared || declared.version !== 1
    || Object.entries(identity).some(([key, value]) => declared[key as keyof Journal] !== value)
    || !((declared.state === 'creating' && Object.keys(declared).length === 7)
      || (declared.state === 'pending' && Object.keys(declared).length === 8 && isR2CreationDate(declared.creationDate)))) {
    throw new Error(`R2 ownership record does not match the account, Worker or binding at ${path}.`);
  }
  return declared;
}

export async function provisionR2Ownership(
  projectDir: string, target: Target, bindings: R2Binding[], manifest: CloudflareDeployManifest | null,
  resolveToken: () => string,
  requireRecorded = false,
): Promise<OwnedR2[]> {
  const owned = ownedR2Records(manifest, target);
  const directory = stateDirectory(projectDir);
  const expected = new Set(bindings.map(entry => journalPath(projectDir, entry.binding)));
  if (directory && readdirSync(directory).some(name =>
    name.startsWith(prefix) && name.endsWith(suffix) && !expected.has(join(directory, name)))) {
    throw new Error('An unfinished R2 create is missing from the managed plan. Restore the original binding before retrying.');
  }
  if (!bindings.length) return [];
  if (!accountPattern.test(target.accountId) || !workerPattern.test(target.workerName)) throw new Error('Invalid Cloudflare account or Worker for R2.');
  const accountId = target.accountId.toLowerCase();
  const candidates = bindings.map(entry => {
    const identity = { ...entry, accountId, workerName: target.workerName };
    const previous = owned.find(record => record.binding === entry.binding || record.id === entry.name);
    if (previous && (previous.id !== entry.name || previous.binding !== entry.binding || previous.metadata.jurisdiction !== entry.jurisdiction)) {
      throw new Error('Cannot rename or repoint an owned R2 binding or change its jurisdiction.');
    }
    const path = journalPath(projectDir, entry.binding);
    const journal = readJournal(path, identity);
    if (requireRecorded && !previous && !journal) {
      throw new Error(`Cannot resume a published Worker without the R2 ownership record for '${entry.binding}'.`);
    }
    if (journal?.state === 'creating') throw new Error(`The previous R2 create result is unknown at ${path}. No bucket may be adopted.`);
    if (previous && journal && previous.metadata.r2CreationDate !== journal.creationDate) {
      throw new Error('Pending and completed R2 ownership records disagree.');
    }
    return { identity, path, creationDate: previous?.metadata.r2CreationDate ?? journal?.creationDate };
  });
  const { buckets: api } = bindCloudflareDeploy({ accountId, apiToken: resolveToken() });
  for (const { identity, creationDate } of candidates) {
    if (creationDate) {
      await api.verify({ ...identity, creationDate });
    } else if (await api.lookup(identity)) {
      throw new Error(`R2 bucket '${identity.name}' exists without ownership proof; names alone cannot grant ownership.`);
    }
  }

  const records: OwnedR2[] = [];
  for (const candidate of candidates) {
    const { identity, path } = candidate;
    let { creationDate } = candidate;
    if (!creationDate) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      stateDirectory(projectDir);
      const intent = { ...identity, version: 1, state: 'creating' };
      try {
        writeExclusive(path, intent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another deploy already recorded R2 creation.', { cause: error });
        throw error;
      }
      syncDirectory(dirname(path));
      syncDirectory(projectDir);
      try {
        ({ creationDate } = await api.create(identity));
        writePending(path, { ...intent, state: 'pending', creationDate });
      } catch (error) {
        throw new Error(`R2 creation or ownership could not be confirmed; inspect ${path} before retrying.`, { cause: error });
      }
    }
    records.push({
      type: 'r2_bucket', name: identity.name, id: identity.name, binding: identity.binding, source: 'created', managed: true,
      metadata: { r2Ownership: R2_OWNERSHIP_FORMAT, r2CreationDate: creationDate, jurisdiction: identity.jurisdiction },
    });
  }
  return records;
}

export function finalizeR2Ownership(projectDir: string, target: Target, records: OwnedR2[]): void {
  if (records.length === 0) return;
  stateDirectory(projectDir);
  const committed = ownedR2Records(readCloudflareDeployManifest(projectDir), target);
  const paths: string[] = [];
  for (const record of records) {
    const path = journalPath(projectDir, record.binding);
    const journal = readJournal(path, {
      accountId: target.accountId.toLowerCase(), workerName: target.workerName,
      name: record.id, binding: record.binding, jurisdiction: record.metadata.jurisdiction,
    });
    if (!journal) continue;
    if (journal.state !== 'pending' || !committed.some(entry => entry.binding === record.binding && entry.id === record.id
      && entry.metadata.jurisdiction === journal.jurisdiction && entry.metadata.r2CreationDate === journal.creationDate)) {
      throw new Error('Cannot clear R2 ownership before a matching manifest is written.');
    }
    paths.push(path);
  }
  if (!paths.length) return;
  const fd = openSync(getCloudflareDeployManifestPath(projectDir), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dirname(paths[0]));
  for (const path of paths) unlinkSync(path);
  syncDirectory(dirname(paths[0]));
}
