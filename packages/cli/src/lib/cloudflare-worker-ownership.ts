import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  isManagedWorkerName, parseWorkerOwnership, WORKER_OWNERSHIP_FORMAT,
  type WorkerIdentity, type WorkerOwnership,
} from '@flarebase/shared';
import { getCloudflareDeployManifestPath, readCloudflareDeployManifest, type CloudflareDeployManifest } from './cloudflare-deploy-manifest.js';
import { bindCloudflareDeploy } from './bind-cloudflare-deploy.js';
import { readOwnershipJson, syncDirectory, writeExclusive, writePending } from './cloudflare-ownership-file.js';

type Target = { accountId: string; workerName: string };
type Journal = Target & { version: 1; tag: string; } & (
  { state: 'creating' } | { state: 'pending'; ownership: WorkerOwnership }
);

export function getWorkerJournalPath(projectDir: string): string {
  return join(projectDir, '.flarebase', 'cloudflare-worker.pending.json');
}

function assertTarget(target: Target): Target {
  if (!/^[a-f0-9]{32}$/i.test(target.accountId) || !isManagedWorkerName(target.workerName)) {
    throw new Error('Invalid Cloudflare account or Worker for deployment.');
  }
  return { accountId: target.accountId.toLowerCase(), workerName: target.workerName };
}

function assertStateDirectory(path: string, allowMissing: boolean): void {
  try {
    if (!lstatSync(dirname(path)).isDirectory()) throw new Error('Worker ownership requires a regular .flarebase directory.');
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function readJournal(path: string, target: Target): Journal | null {
  assertStateDirectory(path, true);
  const input = readOwnershipJson(path);
  if (input === undefined) return null;
  const raw = input as Journal | null;
  if (!raw || raw.version !== 1 || raw.accountId !== target.accountId || raw.workerName !== target.workerName
    || typeof raw.tag !== 'string' || !/^flarebase-lean-core-[a-f0-9]{32}$/.test(raw.tag)
    || !((raw.state === 'creating' && Object.keys(raw).length === 5)
      || (raw.state === 'pending' && Object.keys(raw).length === 6 && parseWorkerOwnership(raw.ownership)))) {
    throw new Error(`Worker ownership record is invalid or does not match the account and Worker at ${path}.`);
  }
  return raw;
}

export function requireWorkerOwnership(manifest: CloudflareDeployManifest): WorkerIdentity {
  const proof = parseWorkerOwnership(manifest.worker.ownership);
  if (!proof || !isManagedWorkerName(manifest.worker.name)) {
    throw new Error('No verified Worker ownership in the Lean Core deploy manifest. An existing Worker cannot be adopted by name.');
  }
  return { name: manifest.worker.name, id: proof.id, createdOn: proof.createdOn };
}

export function toWorkerOwnership(worker: WorkerIdentity): WorkerOwnership {
  return { format: WORKER_OWNERSHIP_FORMAT, id: worker.id, createdOn: worker.createdOn };
}

function sameWorker(a: WorkerIdentity, b: WorkerIdentity): boolean {
  return a.id.toLowerCase() === b.id.toLowerCase() && a.createdOn === b.createdOn && a.name === b.name;
}

export async function ensureWorkerOwnership(
  projectDir: string, requested: Target, manifest: CloudflareDeployManifest | null, token: string,
): Promise<WorkerIdentity & { deployed: boolean }> {
  const target = assertTarget(requested);
  const path = getWorkerJournalPath(projectDir);
  const journal = readJournal(path, target);
  if (manifest && (manifest.accountId.toLowerCase() !== target.accountId || manifest.worker.name !== target.workerName)) {
    throw new Error('Worker manifest belongs to a different Cloudflare account or Worker.');
  }
  const completed = manifest ? requireWorkerOwnership(manifest) : null;
  const pending = journal?.state === 'pending'
    ? { name: target.workerName, id: journal.ownership.id, createdOn: journal.ownership.createdOn }
    : null;
  if (completed && journal && (!pending || !sameWorker(completed, pending))) {
    throw new Error('Pending and completed Worker ownership records disagree.');
  }
  const { worker: workers } = bindCloudflareDeploy({ accountId: target.accountId, apiToken: token });
  const proof = completed ?? pending;
  if (proof) {
    const owned = await workers.verify(proof);
    if (!owned) throw new Error('Worker ownership could not be verified.');
    // Completed ownership proves this Worker already had a live release, even if
    // the provider omits the optional deployed_on property in a later response.
    return { ...proof, deployed: !!completed || owned.deployed };
  }

  const found = await workers.lookup(target.workerName);
  if (journal?.state === 'creating') {
    // An interrupted creation with no ID is never recovered by name alone.
    if (!found || found.name !== target.workerName || !found.tags.includes(journal.tag)) {
      throw new Error(`The previous Worker reservation is unconfirmed at ${path}. No Worker may be adopted by name.`);
    }
    const { name, id, createdOn, deployed } = found;
    writePending(path, { ...journal, state: 'pending', ownership: toWorkerOwnership(found) });
    return { name, id, createdOn, deployed };
  }
  if (found) throw new Error(`Worker '${target.workerName}' exists without ownership proof. Use a fresh Worker name.`);

  const intent: Journal = { ...target, version: 1, state: 'creating', tag: `flarebase-lean-core-${randomBytes(16).toString('hex')}` };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertStateDirectory(path, false);
  try {
    writeExclusive(path, intent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another deploy already recorded the Worker reservation.', { cause: error });
    throw error;
  }
  syncDirectory(dirname(path));
  syncDirectory(projectDir);
  try {
    const created = await workers.create(target.workerName, intent.tag);
    writePending(path, { ...intent, state: 'pending', ownership: toWorkerOwnership(created) });
    return { name: created.name, id: created.id, createdOn: created.createdOn, deployed: false };
  } catch (error) {
    throw new Error(`Worker reservation was not confirmed. Keep ${path} and inspect Cloudflare before retrying.`, { cause: error });
  }
}

export function finalizeWorkerOwnership(projectDir: string, requested: Target, worker: WorkerIdentity): void {
  const target = assertTarget(requested);
  const path = getWorkerJournalPath(projectDir);
  const journal = readJournal(path, target);
  if (!journal) return;
  const manifest = readCloudflareDeployManifest(projectDir);
  if (journal.state !== 'pending' || !manifest || manifest.accountId.toLowerCase() !== target.accountId
    || !sameWorker(requireWorkerOwnership(manifest), worker)
    || !sameWorker(worker, { name: target.workerName, ...journal.ownership })) {
    throw new Error('Cannot clear Worker ownership before a matching manifest is written.');
  }
  const fd = openSync(getCloudflareDeployManifestPath(projectDir), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dirname(path));
  unlinkSync(path);
  syncDirectory(dirname(path));
}
