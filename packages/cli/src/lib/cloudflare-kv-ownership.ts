import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  KV_OWNERSHIP_FORMAT, getCloudflareDeployManifestPath, readCloudflareDeployManifest,
  type CloudflareDeployManifest, type CloudflareResourceRecord,
} from './cloudflare-deploy-manifest.js';
import { syncDirectory, writeExclusive, writePending } from './cloudflare-ownership-file.js';
import { buildManagedWorkerResourceName, isCloudflareKvTitle } from './managed-resource-names.js';

const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BINDING = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const JOURNAL_PREFIX = 'cloudflare-kv-';
const JOURNAL_SUFFIX = '.pending.json';

export type KvTarget = { accountId: string; workerName: string };
export type KvRemoteNamespace = { id: string; title: string };
export type KvBindingPlan = {
  managed: Array<{ name: string; binding: string; title?: string }>;
  external: Array<{ binding: string; id: string }>;
};

type KvIdentity = KvTarget & { binding: string; title: string };
type Journal = KvIdentity & { version: 1 } & (
  { state: 'creating' } | { state: 'pending'; id: string }
);
type OwnedKv = CloudflareResourceRecord & {
  type: 'kv_namespace'; id: string; binding: string; managed: true; source: 'created';
  metadata: { kvOwnership: typeof KV_OWNERSHIP_FORMAT; resourceName: string };
};

export function isKvNamespaceId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
}

function identityFor(target: KvTarget, binding: string, title?: string): KvIdentity {
  if (!ACCOUNT_ID.test(target.accountId) || !WORKER_NAME.test(target.workerName) || !BINDING.test(binding)) {
    throw new Error('Invalid Cloudflare account, Worker name, or KV binding.');
  }
  const declared = title?.trim() ?? '';
  const resolved = declared || buildManagedWorkerResourceName(target.workerName, 'kv', binding);
  if (!isCloudflareKvTitle(resolved)) {
    throw new Error(
      `KV title '${resolved}' is invalid. Use 1–64 letters, numbers, underscores, or hyphens, starting with a letter or number.`,
    );
  }
  return {
    accountId: target.accountId.toLowerCase(), workerName: target.workerName, binding,
    title: resolved,
  };
}

/** Classify source Wrangler IDs as external, without granting deletion authority. */
export function planKvBindings(
  config: Record<string, { binding: string; title?: string }> | undefined,
  wranglerBindings: unknown = [],
): KvBindingPlan {
  if (!Array.isArray(wranglerBindings)) throw new Error('Invalid Wrangler KV bindings.');
  if (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config))) {
    throw new Error('config.kv must be an object.');
  }
  const configured = new Map([['KV', 'internal']]);
  const titles = new Map<string, string>();
  // A rule declaration for KV itself does not replace the internal managed binding.
  const declared = new Set<string>();
  for (const [name, entry] of Object.entries(config ?? {})) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(name) || typeof entry?.binding !== 'string'
      || !BINDING.test(entry.binding) || declared.has(entry.binding)) {
      throw new Error('Each config.kv entry requires a unique, valid binding.');
    }
    if (entry.title !== undefined) {
      const title = typeof entry.title === 'string' ? entry.title.trim() : '';
      if (!isCloudflareKvTitle(title)) {
        throw new Error(`KV title for '${entry.binding}' must be 1–64 letters, numbers, underscores, or hyphens.`);
      }
      titles.set(entry.binding, title);
    }
    declared.add(entry.binding);
    if (entry.binding !== 'KV') configured.set(entry.binding, name);
  }

  const external: KvBindingPlan['external'] = [];
  const seen = new Set<string>();
  for (const item of wranglerBindings) {
    if (!item || typeof item.binding !== 'string' || !BINDING.test(item.binding) || seen.has(item.binding)) {
      throw new Error('Each Wrangler KV entry requires a unique, valid binding.');
    }
    const { binding, id } = item;
    seen.add(binding);
    const placeholder = id === 'local' || id === 'placeholder';
    if (binding === 'KV') {
      if (!placeholder || item.preview_id !== undefined || item.remote !== undefined) {
        throw new Error('The internal KV binding is CLI-managed; do not supply an external ID or overrides.');
      }
    } else if (isKvNamespaceId(id)) {
      external.push({ binding, id: id.toLowerCase() });
      configured.delete(binding);
    } else if (!placeholder || !configured.has(binding) || item.preview_id !== undefined || item.remote !== undefined) {
      throw new Error('External Wrangler KV requires an explicit namespace ID; managed KV placeholders require config.kv.');
    }
  }

  return {
    managed: [...configured].map(([binding, name]) => {
      const title = titles.get(binding);
      return title ? { binding, name, title } : { binding, name };
    }),
    external,
  };
}

export function isOwnedKv(record: CloudflareResourceRecord): record is OwnedKv {
  return record.type === 'kv_namespace' && record.source === 'created' && record.managed === true
    && typeof record.binding === 'string' && BINDING.test(record.binding) && isKvNamespaceId(record.id)
    && record.metadata?.kvOwnership === KV_OWNERSHIP_FORMAT
    && record.metadata.legacyOwnershipUnverified !== true && typeof record.metadata.resourceName === 'string';
}

/** No reconstructed (old or external) record can grant KV ownership. */
export function ownedKvRecords(manifest: CloudflareDeployManifest | null, target: KvTarget): OwnedKv[] {
  if (!manifest) return [];
  if (manifest.accountId.toLowerCase() !== target.accountId.toLowerCase() || manifest.worker.name !== target.workerName) {
    throw new Error('KV manifest belongs to a different Cloudflare account or Worker.');
  }
  const owned: OwnedKv[] = [];
  const ids = new Set<string>();
  const bindings = new Set<string>();
  for (const record of manifest.resources.filter(r => r.type === 'kv_namespace')) {
    if (record.managed === false && record.source === 'manual') continue;
    if (!isOwnedKv(record) || !isCloudflareKvTitle(record.metadata.resourceName)
      || ids.has(record.id.toLowerCase()) || bindings.has(record.binding)) {
      throw new Error('KV manifest contains an unverified or ambiguous ownership record. Existing namespaces cannot be adopted.');
    }
    ids.add(record.id.toLowerCase());
    bindings.add(record.binding);
    owned.push(record);
  }
  return owned;
}

function journalPath(projectDir: string, binding: string): string {
  if (!BINDING.test(binding)) throw new Error('Invalid KV binding.');
  const key = createHash('sha256').update(binding).digest('hex');
  return join(projectDir, '.flarebase', `${JOURNAL_PREFIX}${key}${JOURNAL_SUFFIX}`);
}

function stateDirectory(projectDir: string): string | null {
  const directory = join(projectDir, '.flarebase');
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error('KV ownership requires a regular .flarebase directory.');
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function readJournal(projectDir: string, identity: KvIdentity): Journal | null {
  if (!stateDirectory(projectDir)) return null;
  const path = journalPath(projectDir, identity.binding);
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) throw new Error('Not a regular file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid KV ownership file');
    const value = JSON.parse(readFileSync(fd, 'utf8')) as Journal;
    const { accountId, workerName, binding, title } = identity;
    if (!value || value.version !== 1 || value.accountId !== accountId || value.workerName !== workerName
      || value.binding !== binding || value.title !== title
      || !((value.state === 'creating' && Object.keys(value).length === 6)
        || (value.state === 'pending' && Object.keys(value).length === 7 && isKvNamespaceId(value.id)))) {
      throw new Error('Invalid KV ownership identity');
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && fd === undefined) return null;
    throw new Error(`KV ownership record is invalid or does not match the account and Worker at ${path}.`, { cause: error });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function assertAllPendingBindingsAccountedFor(projectDir: string, bindings: string[]): void {
  const directory = stateDirectory(projectDir);
  if (!directory) return;
  const expected = new Set(bindings.map(binding => journalPath(projectDir, binding)));
  for (const name of readdirSync(directory)) {
    if (name.startsWith(JOURNAL_PREFIX) && name.endsWith(JOURNAL_SUFFIX) && !expected.has(join(directory, name))) {
      throw new Error('An unfinished KV creation is no longer in the managed binding plan. Restore the original configuration before retrying.');
    }
  }
}

export function ensureKvOwnership(options: {
  projectDir: string;
  target: KvTarget;
  requireRecorded?: boolean;
  manifest: CloudflareDeployManifest | null;
  plan: KvBindingPlan;
  list: () => KvRemoteNamespace[];
  create: (title: string) => string;
}): OwnedKv[] {
  const { projectDir, target, manifest, plan } = options;
  const owned = ownedKvRecords(manifest, target);
  assertAllPendingBindingsAccountedFor(projectDir, plan.managed.map(r => r.binding));

  const required = plan.managed.map(({ binding, name, title }) => {
    const identity = identityFor(target, binding, title);
    const completed = owned.find(r => r.binding === binding);
    if (completed && completed.metadata.resourceName !== identity.title) {
      throw new Error(
        `KV title '${identity.title}' does not match owned namespace '${completed.metadata.resourceName}' for '${binding}'. Titles cannot be changed in place.`,
      );
    }
    const journal = readJournal(projectDir, identity);
    if (options.requireRecorded && !completed && !journal) {
      throw new Error(`Cannot resume a published Worker without the KV ownership record for '${binding}'.`);
    }
    if (journal?.state === 'creating') {
      throw new Error(`The previous KV creation result is unknown for '${binding}'. Inspect the pending record and account; no namespace will be adopted.`);
    }
    if (completed && journal && completed.id.toLowerCase() !== journal.id.toLowerCase()) {
      throw new Error(`Pending and completed KV records disagree for '${binding}'.`);
    }
    return { name, identity, id: completed?.id ?? journal?.id };
  });

  const namespaces = options.list();
  for (const external of plan.external) {
    if (owned.some(record => record.binding === external.binding || record.id.toLowerCase() === external.id)
      || required.some(record => record.id?.toLowerCase() === external.id)) {
      throw new Error(`Cannot reclassify an owned KV namespace as external for '${external.binding}'.`);
    }
    if (namespaces.filter(entry => entry.id.toLowerCase() === external.id).length !== 1) {
      throw new Error(`Cannot verify external KV '${external.binding}' by ID in the selected Cloudflare account.`);
    }
  }

  // Verify all existing targets before issuing any KV creates.
  for (const { identity, id } of required) {
    const matches = namespaces.filter(entry => entry.title === identity.title);
    const byId = id ? namespaces.filter(entry => entry.id.toLowerCase() === id.toLowerCase()) : [];
    if (!id && matches.length !== 0) {
      throw new Error(`KV '${identity.binding}' already exists without ownership proof; names do not authorize adoption.`);
    }
    if (id && (matches.length !== 1 || byId.length !== 1 || matches[0] !== byId[0])) {
      throw new Error(`Cannot verify recorded KV '${identity.binding}' by ID and title in the selected account.`);
    }
  }

  const knownIds = new Set(namespaces.map(entry => entry.id.toLowerCase()));
  return required.map(({ name, identity, id }) => {
    if (!id) {
      const path = journalPath(projectDir, identity.binding);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      stateDirectory(projectDir);
      try {
        writeExclusive(path, { ...identity, version: 1, state: 'creating' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('Another deploy already recorded creation of this KV namespace. Rerun after it completes.', { cause: error });
        }
        throw error;
      }
      syncDirectory(dirname(path));
      syncDirectory(projectDir);
      try {
        id = options.create(identity.title);
        if (!isKvNamespaceId(id) || knownIds.has(id.toLowerCase())) {
          throw new Error('Cloudflare did not return a new valid KV namespace ID.');
        }
        writePending(path, { ...identity, version: 1, state: 'pending', id });
        knownIds.add(id.toLowerCase());
      } catch (error) {
        throw new Error(`KV creation or ownership recording could not be confirmed. Inspect ${path} before retrying.`, { cause: error });
      }
    }
    return {
      type: 'kv_namespace', name, binding: identity.binding, id, managed: true, source: 'created',
      metadata: { resourceName: identity.title, kvOwnership: KV_OWNERSHIP_FORMAT },
    };
  });
}

export function finalizeKvOwnership(projectDir: string, target: KvTarget, records: OwnedKv[]): void {
  const completed = ownedKvRecords(readCloudflareDeployManifest(projectDir), target);
  const paths: string[] = [];
  for (const record of records) {
    const identity = identityFor(target, record.binding, record.metadata.resourceName);
    const journal = readJournal(projectDir, identity);
    if (!journal) continue;
    if (journal.state !== 'pending' || !completed.some(r => r.binding === record.binding
      && r.id.toLowerCase() === record.id.toLowerCase() && r.id.toLowerCase() === journal.id.toLowerCase())) {
      throw new Error('Cannot clear pending KV ownership before a matching manifest is written.');
    }
    paths.push(journalPath(projectDir, record.binding));
  }
  if (paths.length === 0) return;
  const directory = dirname(paths[0]);
  const fd = openSync(getCloudflareDeployManifestPath(projectDir), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(directory);
  for (const path of paths) unlinkSync(path);
  syncDirectory(directory);
}
