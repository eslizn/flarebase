import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  getCloudflareDeployManifestPath, readCloudflareDeployManifest,
  VECTORIZE_OWNERSHIP_FORMAT, isVectorizeCreationDate, isVectorizeOwnershipTag,
  type CloudflareDeployManifest, type CloudflareResourceRecord,
} from './cloudflare-deploy-manifest.js';
import { readOwnershipJson, syncDirectory, writeExclusive, writePending } from './cloudflare-ownership-file.js';
import { bindCloudflareDeploy } from './bind-cloudflare-deploy.js';
import { buildManagedWorkerResourceName } from './managed-resource-names.js';

const accountPattern = /^[a-f0-9]{32}$/i;
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
const bindingPattern = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const logicalNamePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
const metrics = ['cosine', 'euclidean', 'dot-product'] as const;
type Metric = typeof metrics[number];
type DimensionConfig = { dimensions: number; metric: Metric };
type Target = { accountId: string; workerName: string };
export type VectorizeBinding = { binding: string; indexName: string };
export type VectorizePlan = {
  managed: Array<{ name: string; binding: string; indexName?: string } & DimensionConfig>;
  external: VectorizeBinding[];
};
type Identity = Target & DimensionConfig & { name: string; binding: string; indexName: string };
type Journal = Identity & { version: 1; ownershipTag: string } & (
  { state: 'creating' } | { state: 'pending'; createdOn: string }
);
type OwnedVectorize = CloudflareResourceRecord & {
  type: 'vectorize'; id: string; binding: string; managed: true; source: 'created';
  metadata: {
    vectorizeOwnership: typeof VECTORIZE_OWNERSHIP_FORMAT;
    vectorizeCreatedOn: string;
    vectorizeOwnershipTag: string;
  };
};
const prefix = 'cloudflare-vectorize-';
const suffix = '.pending.json';

function dimensionConfig(input: { dimensions?: unknown; metric?: unknown }): DimensionConfig {
  const dimensions = input.dimensions ?? 1536;
  const metric = input.metric ?? 'cosine';
  if (typeof dimensions !== 'number' || !Number.isInteger(dimensions) || dimensions < 1 || dimensions > 1536
    || !metrics.includes(metric as Metric)) {
    throw new Error('Vectorize requires dimensions 1–1536 and a supported distance metric.');
  }
  return { dimensions, metric: metric as Metric };
}

/** A root Wrangler index_name designates an external binding, not an ownership claim. */
export function planVectorizeBindings(
  configured: Record<string, { dimensions?: number; metric?: string; binding?: string; indexName?: string }> | undefined,
  wranglerBindings: unknown = [],
): VectorizePlan {
  if ((configured !== undefined && (!configured || typeof configured !== 'object' || Array.isArray(configured)))
    || !Array.isArray(wranglerBindings)) throw new Error('Invalid Vectorize binding configuration.');
  const external: VectorizeBinding[] = [];
  for (const entry of wranglerBindings) {
    if (typeof entry?.binding !== 'string' || !bindingPattern.test(entry.binding)
      || typeof entry.index_name !== 'string' || !namePattern.test(entry.index_name)
      || external.some(r => r.binding === entry.binding)) {
      throw new Error('Each Wrangler Vectorize entry requires a unique binding and a valid index_name.');
    }
    external.push({ binding: entry.binding, indexName: entry.index_name });
  }

  const managed: VectorizePlan['managed'] = [];
  const declared = new Set<string>();
  for (const [name, config] of Object.entries(configured ?? {})) {
    if (!logicalNamePattern.test(name) || !config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Invalid config.vectorize declaration.');
    }
    const binding = config.binding ?? `VECTORIZE_${name.toUpperCase()}`;
    if (typeof binding !== 'string' || !bindingPattern.test(binding) || declared.has(binding)) {
      throw new Error('Each config.vectorize entry requires a unique, valid binding.');
    }
    declared.add(binding);
    const dimensions = dimensionConfig(config);
    let indexName: string | undefined;
    if (config.indexName !== undefined) {
      indexName = typeof config.indexName === 'string' ? config.indexName.trim() : '';
      if (!namePattern.test(indexName)) {
        throw new Error('config.vectorize indexName must be 1–64 lowercase letters, numbers, or hyphens and start with a letter.');
      }
    }
    if (!external.some(entry => entry.binding === binding)) {
      managed.push({ name, binding, ...dimensions, ...(indexName ? { indexName } : {}) });
    }
  }
  return { managed, external };
}

export function isOwnedVectorize(record: CloudflareResourceRecord): record is OwnedVectorize {
  return record.type === 'vectorize' && typeof record.id === 'string' && namePattern.test(record.id)
    && typeof record.binding === 'string' && bindingPattern.test(record.binding)
    && record.source === 'created' && record.managed === true
    && record.metadata?.legacyOwnershipUnverified !== true
    && record.metadata?.vectorizeOwnership === VECTORIZE_OWNERSHIP_FORMAT
    && isVectorizeCreationDate(record.metadata.vectorizeCreatedOn)
    && isVectorizeOwnershipTag(record.metadata.vectorizeOwnershipTag);
}

export function ownedVectorizeRecords(manifest: CloudflareDeployManifest | null, target: Target): OwnedVectorize[] {
  if (!manifest) return [];
  if (!accountPattern.test(target.accountId) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(target.workerName)
    || manifest.accountId.toLowerCase() !== target.accountId.toLowerCase() || manifest.worker.name !== target.workerName) {
    throw new Error('Vectorize manifest belongs to a different Cloudflare account or Worker.');
  }
  const owned: OwnedVectorize[] = [];
  for (const record of manifest.resources.filter(resource => resource.type === 'vectorize')) {
    if (record.managed === false && record.source === 'manual') continue;
    if (!isOwnedVectorize(record)
      || owned.some(entry => entry.binding === record.binding || entry.id === record.id)) {
      throw new Error('Vectorize manifest contains an unverified or ambiguous ownership record. No index will be adopted.');
    }
    owned.push(record);
  }
  return owned;
}

function journalPath(projectDir: string, binding: string): string {
  const digest = createHash('sha256').update(binding).digest('hex');
  return join(projectDir, '.flarebase', `${prefix}${digest}${suffix}`);
}

function projectStateDirectory(projectDir: string): string | null {
  const directory = join(projectDir, '.flarebase');
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error('Vectorize ownership requires a regular .flarebase directory.');
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function readJournal(path: string, identity: Pick<Identity, 'accountId' | 'workerName' | 'name' | 'binding' | 'indexName'>
  & Partial<DimensionConfig>): Journal | null {
  const data = readOwnershipJson(path);
  if (data === undefined) return null;
  const actual = data as Journal | null;
  if (!actual || actual.version !== 1 || !isVectorizeOwnershipTag(actual.ownershipTag)
    || Object.entries(identity).some(([key, value]) => actual[key as keyof Journal] !== value)
    || !((actual.state === 'creating' && Object.keys(actual).length === 10)
      || (actual.state === 'pending' && Object.keys(actual).length === 11 && isVectorizeCreationDate(actual.createdOn)))) {
    throw new Error(`Vectorize ownership record is invalid or does not match the requested deployment at ${path}.`);
  }
  return actual;
}

export async function provisionVectorizeOwnership(
  projectDir: string,
  target: Target,
  plan: VectorizePlan,
  manifest: CloudflareDeployManifest | null,
  resolveToken: () => string,
  requireRecorded = false,
): Promise<OwnedVectorize[]> {
  const owned = ownedVectorizeRecords(manifest, target);
  const directory = projectStateDirectory(projectDir);
  const pending = new Set(plan.managed.map(({ binding }) => journalPath(projectDir, binding)));
  if (directory && readdirSync(directory).some(file => file.startsWith(prefix) && file.endsWith(suffix) && !pending.has(join(directory, file)))) {
    throw new Error('An unfinished Vectorize create is missing from the managed plan; restore the original configuration.');
  }
  if (plan.managed.length === 0 && plan.external.length === 0) return [];
  const accountId = target.accountId.toLowerCase();
  if (!accountPattern.test(accountId) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(target.workerName)) {
    throw new Error('Invalid account or Worker for Vectorize provisioning.');
  }
  const candidates = plan.managed.map(entry => {
    const identity = {
      ...entry,
      accountId,
      workerName: target.workerName,
      indexName: entry.indexName ?? buildManagedWorkerResourceName(target.workerName, 'vectorize', entry.name),
    };
    const path = journalPath(projectDir, entry.binding);
    const completed = owned.find(record => record.binding === entry.binding);
    const journal = readJournal(path, identity);
    if (requireRecorded && !completed && !journal) {
      throw new Error(`Cannot resume a published Worker without the Vectorize ownership record for '${entry.binding}'.`);
    }
    if (completed && completed.id !== identity.indexName) throw new Error('Cannot change the index of an owned Vectorize binding.');
    if (journal?.state === 'creating') {
      throw new Error(`The previous Vectorize create result is unknown at ${path}. No index will be adopted.`);
    }
    if (completed && journal && (completed.metadata.vectorizeCreatedOn !== journal.createdOn
      || completed.metadata.vectorizeOwnershipTag !== journal.ownershipTag)) {
      throw new Error('Pending and completed Vectorize records disagree.');
    }
    return {
      identity, path,
      createdOn: completed?.metadata.vectorizeCreatedOn ?? journal?.createdOn,
      tag: completed?.metadata.vectorizeOwnershipTag ?? journal?.ownershipTag,
    };
  });

  const { vectorIndex } = bindCloudflareDeploy({ accountId, apiToken: resolveToken() });
  for (const external of plan.external) {
    if (owned.some(entry => entry.binding === external.binding || entry.id === external.indexName)
      || candidates.some(entry => entry.identity.indexName === external.indexName)) {
      throw new Error('Cannot reclassify an owned Vectorize index as external.');
    }
    if (!await vectorIndex.lookup(external.indexName)) throw new Error('Cannot verify external Vectorize index in the selected account.');
  }
  // All lookups are read-only and finish before a create can happen.
  for (const { identity, createdOn, tag } of candidates) {
    const current = await vectorIndex.lookup(identity.indexName);
    if (createdOn && tag) {
      if (!current || current.name !== identity.indexName || current.createdOn !== createdOn || current.reservationTag !== tag
        || current.dimensions !== identity.dimensions || current.metric !== identity.metric) {
        throw new Error(`Cannot verify recorded Vectorize index identity and configuration for '${identity.binding}'.`);
      }
    } else if (current) {
      throw new Error(`Vectorize index '${identity.indexName}' exists without ownership proof; no index may be adopted by name.`);
    }
  }
  const result: OwnedVectorize[] = [];
  for (const candidate of candidates) {
    const { identity, path } = candidate;
    let { createdOn, tag } = candidate;
    if (!createdOn || !tag) {
      tag = `flarebase:lean-core-v1:${randomBytes(16).toString('hex')}`;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      projectStateDirectory(projectDir);
      const intent = { ...identity, version: 1, state: 'creating', ownershipTag: tag };
      try {
        writeExclusive(path, intent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('Another deploy already recorded Vectorize creation. Rerun after it completes.', { cause: error });
        }
        throw error;
      }
      syncDirectory(dirname(path));
      syncDirectory(projectDir);
      try {
        const created = await vectorIndex.create({
          name: identity.indexName, reservationTag: tag, dimensions: identity.dimensions, metric: identity.metric,
        });
        if (created?.name !== identity.indexName || created.reservationTag !== tag || !isVectorizeCreationDate(created.createdOn)
          || created.dimensions !== identity.dimensions || created.metric !== identity.metric) {
          throw new Error('Vectorize did not confirm the expected creation metadata.');
        }
        createdOn = created.createdOn;
        writePending(path, { ...intent, state: 'pending', createdOn });
      } catch (error) {
        throw new Error(`Vectorize creation or ownership could not be confirmed; inspect ${path} before retrying.`, { cause: error });
      }
    }
    result.push({
      type: 'vectorize', id: identity.indexName, binding: identity.binding, name: identity.name, source: 'created', managed: true,
      metadata: { vectorizeOwnership: VECTORIZE_OWNERSHIP_FORMAT, vectorizeCreatedOn: createdOn, vectorizeOwnershipTag: tag },
    });
  }
  return result;
}

export function finalizeVectorizeOwnership(projectDir: string, target: Target, records: OwnedVectorize[]): void {
  if (records.length === 0) return;
  projectStateDirectory(projectDir);
  const completed = ownedVectorizeRecords(readCloudflareDeployManifest(projectDir), target);
  const paths: string[] = [];
  for (const record of records) {
    const path = journalPath(projectDir, record.binding);
    const journal = readJournal(path, {
      accountId: target.accountId.toLowerCase(), workerName: target.workerName, name: record.name, binding: record.binding, indexName: record.id,
    });
    if (!journal) continue;
    if (journal.state !== 'pending' || !completed.some(entry => entry.id === record.id && entry.binding === record.binding
      && entry.metadata.vectorizeCreatedOn === journal.createdOn && entry.metadata.vectorizeOwnershipTag === journal.ownershipTag)) {
      throw new Error('Cannot clear Vectorize ownership before a matching manifest is written.');
    }
    paths.push(path);
  }
  if (paths.length === 0) return;
  const fd = openSync(getCloudflareDeployManifestPath(projectDir), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dirname(paths[0]));
  for (const path of paths) unlinkSync(path);
  syncDirectory(dirname(paths[0]));
}

export function vectorIndexProof(record: OwnedVectorize) {
  return {
    name: record.id,
    createdOn: record.metadata.vectorizeCreatedOn,
    reservationTag: record.metadata.vectorizeOwnershipTag,
  };
}
