import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  getCloudflareDeployManifestPath, readCloudflareDeployManifest, PRIMARY_D1_OWNERSHIP_FORMAT,
  type CloudflareDeployManifest, type CloudflareResourceRecord,
} from './cloudflare-deploy-manifest.js';
import { syncDirectory, writeExclusive, writePending } from './cloudflare-ownership-file.js';
import { buildManagedD1DatabaseName, isCloudflareD1DatabaseName } from './managed-resource-names.js';

const MAX_JOURNAL_BYTES = 4096;

export interface PrimaryD1Target {
  accountId: string;
  workerName: string;
  /** Cloudflare D1 name declared by the business project. Omit to use the generated name. */
  databaseName?: string;
}

type PrimaryD1Identity = PrimaryD1Target & { databaseName: string };
type PrimaryD1Journal = PrimaryD1Identity & { version: 1 } & (
  | { state: 'creating' }
  | { state: 'pending'; databaseId: string }
);
type PrimaryD1Record = CloudflareResourceRecord & {
  binding: 'DB';
  id: string;
  metadata: { resourceName: string; primaryD1Ownership: typeof PRIMARY_D1_OWNERSHIP_FORMAT };
};
type RemoteDatabase = { name: string; uuid: string };

export function getPrimaryD1JournalPath(projectDir: string): string {
  return join(projectDir, '.flarebase', 'cloudflare-primary-d1.pending.json');
}

function identityFor(target: PrimaryD1Target): PrimaryD1Identity {
  const accountId = target.accountId.toLowerCase();
  const workerName = target.workerName;
  if (!/^[a-f0-9]{32}$/.test(accountId) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) {
    throw new Error('Cannot establish primary DB ownership without a valid Cloudflare account and Worker name.');
  }
  const declared = target.databaseName?.trim() ?? '';
  const databaseName = declared || buildManagedD1DatabaseName(workerName, 'primary');
  if (!isCloudflareD1DatabaseName(databaseName)) {
    throw new Error(
      `Primary DB name '${databaseName}' is not a valid Cloudflare D1 name. `
      + 'Use 1–64 letters, numbers, underscores, or hyphens, starting with a letter or number.',
    );
  }
  return { accountId, workerName, databaseName };
}

export function isPrimaryD1Id(id: unknown): id is string {
  return typeof id === 'string' && (
    /^[a-f0-9]{32}$/i.test(id)
    || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
  );
}

export function isOwnedPrimaryD1Resource(record: CloudflareResourceRecord): record is PrimaryD1Record {
  return record.type === 'd1_database' && record.name === 'primary' && record.binding === 'DB' && record.managed === true
    && record.source === 'created' && isPrimaryD1Id(record.id)
    && record.metadata?.primaryD1Ownership === PRIMARY_D1_OWNERSHIP_FORMAT
    && typeof record.metadata.resourceName === 'string';
}

export function resolveCompletedPrimaryD1(
  manifest: CloudflareDeployManifest | null,
  target: PrimaryD1Target,
): PrimaryD1Record | null {
  if (!manifest) return null;
  const identity = identityFor(target);
  if (manifest.accountId.toLowerCase() !== identity.accountId || manifest.worker.name !== identity.workerName) {
    throw new Error('The deploy manifest does not belong to this Cloudflare account and Worker.');
  }
  const databases = manifest.resources.filter(record => record.type === 'd1_database');
  if (databases.length !== 1 || !isOwnedPrimaryD1Resource(databases[0])
    || !isCloudflareD1DatabaseName(databases[0].metadata.resourceName)) {
    throw new Error('The deploy manifest has no Lean Core primary DB ownership record. Use a fresh deployment; existing resources are never adopted.');
  }
  const declared = target.databaseName?.trim() ?? '';
  if (declared && databases[0].metadata.resourceName !== identity.databaseName) {
    throw new Error(
      `Declared primary DB name '${identity.databaseName}' does not match owned database `
      + `'${databases[0].metadata.resourceName}'. D1 names cannot be changed in place.`,
    );
  }
  return databases[0];
}

function checkJournalDirectory(path: string) {
  const parent = dirname(path);
  try {
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Primary DB ownership requires a regular .flarebase directory.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function readJournal(path: string): PrimaryD1Journal | null {
  checkJournalDirectory(path);
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_JOURNAL_BYTES) throw new Error('invalid ownership file');
    const raw = JSON.parse(readFileSync(fd, 'utf8')) as PrimaryD1Journal;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || raw.version !== 1 || (raw.state !== 'creating' && raw.state !== 'pending')) {
      throw new Error('invalid state');
    }
    const identity = identityFor(raw);
    const expectedKeys = ['accountId', 'databaseName', 'state', 'version', 'workerName'];
    if (raw.state === 'pending') expectedKeys.push('databaseId');
    if (Object.keys(raw).sort().join(',') !== expectedKeys.sort().join(',')
      || raw.accountId !== identity.accountId || raw.databaseName !== identity.databaseName
      || (raw.state === 'pending' && !isPrimaryD1Id(raw.databaseId))) {
      throw new Error('invalid identity');
    }
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && fd === undefined) return null;
    throw new Error(`Primary DB ownership record is invalid at ${path}. Restore the record or inspect remote state; do not adopt a database by name.`, { cause: error });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function assertSameTarget(journal: PrimaryD1Journal, identity: PrimaryD1Identity, path: string): void {
  if (journal.accountId !== identity.accountId || journal.workerName !== identity.workerName
    || journal.databaseName !== identity.databaseName) {
    throw new Error(`Primary DB ownership at ${path} belongs to a different Cloudflare account or Worker.`);
  }
}

function primaryRecord(databaseId: string, databaseName: string): PrimaryD1Record {
  return {
    type: 'd1_database',
    name: 'primary',
    binding: 'DB',
    id: databaseId,
    managed: true,
    source: 'created',
    metadata: { resourceName: databaseName, primaryD1Ownership: PRIMARY_D1_OWNERSHIP_FORMAT },
  };
}

/** Reserve creation before a remote mutation and record the resulting ID before returning. */
export function ensurePrimaryD1Ownership(options: {
  projectDir: string;
  target: PrimaryD1Target;
  requireRecorded?: boolean;
  previousManifest: CloudflareDeployManifest | null;
  list: () => RemoteDatabase[];
  create: (databaseName: string) => string;
}): PrimaryD1Record {
  const { projectDir, target } = options;
  const identity = identityFor(target);
  const completed = resolveCompletedPrimaryD1(options.previousManifest, target);
  const path = getPrimaryD1JournalPath(projectDir);
  const journal = readJournal(path);
  if (options.requireRecorded && !completed && !journal) {
    throw new Error('Cannot resume a published Worker without the primary D1 ownership record.');
  }
  if (journal) {
    assertSameTarget(journal, identity, path);
    if (journal.state === 'creating') {
      throw new Error(`The previous primary DB create result is unknown (${path}). Inspect the remote account before proceeding; no database will be adopted or created automatically.`);
    }
    if (completed && completed.id.toLowerCase() !== journal.databaseId.toLowerCase()) {
      throw new Error('The pending primary DB and completed deploy manifest record different IDs.');
    }
  }

  const databases = options.list();
  const byName = databases.filter(database => database.name === identity.databaseName);
  const recordedId = completed?.id ?? (journal?.state === 'pending' ? journal.databaseId : undefined);
  if (recordedId) {
    const byId = databases.filter(database => database.uuid.toLowerCase() === recordedId.toLowerCase());
    if (byName.length !== 1 || byId.length !== 1 || byName[0] !== byId[0]) {
      throw new Error('The recorded primary DB could not be verified by both ID and name in the selected Cloudflare account.');
    }
    return primaryRecord(recordedId, identity.databaseName);
  }
  if (byName.length > 0) {
    throw new Error('A primary DB already exists without ownership proof. Existing databases cannot be adopted by name.');
  }

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  checkJournalDirectory(path);
  try {
    writeExclusive(path, { version: 1, ...identity, state: 'creating' });
    syncDirectory(dirname(path));
    syncDirectory(dirname(dirname(path)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Another deploy already recorded primary DB creation. Rerun after it completes.', { cause: error });
    }
    throw error;
  }

  try {
    const databaseId = options.create(identity.databaseName);
    if (!isPrimaryD1Id(databaseId)) throw new Error('D1 returned no valid ID.');
    writePending(path, { version: 1, ...identity, state: 'pending', databaseId });
    return primaryRecord(databaseId, identity.databaseName);
  } catch (error) {
    throw new Error(`Primary DB creation or ownership recording could not be confirmed. Inspect ${path} before retrying; no database may be adopted by name.`, { cause: error });
  }
}

export function finalizePrimaryD1Ownership(projectDir: string, target: PrimaryD1Target): void {
  const path = getPrimaryD1JournalPath(projectDir);
  const journal = readJournal(path);
  if (!journal) return;
  assertSameTarget(journal, identityFor(target), path);
  const completed = resolveCompletedPrimaryD1(readCloudflareDeployManifest(projectDir), target);
  if (journal.state !== 'pending' || !completed || completed.id.toLowerCase() !== journal.databaseId.toLowerCase()) {
    throw new Error('Cannot clear pending primary DB ownership before a matching deploy manifest is written.');
  }
  const fd = openSync(getCloudflareDeployManifestPath(projectDir), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(path));
  unlinkSync(path);
  syncDirectory(dirname(path));
}
