import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  isManagedWorkerName, ownedTurnstileIdentity, parseTurnstileIdentity, parseWorkerOwnership, TURNSTILE_OWNERSHIP_FORMAT,
  type TurnstileIdentity,
} from '@flarebase/shared';
import { getCloudflareDeployManifestPath, readCloudflareDeployManifest, type CloudflareDeployManifest, type CloudflareResourceRecord } from './cloudflare-deploy-manifest.js';
import { readOwnershipJson, syncDirectory, writeExclusive, writePending } from './cloudflare-ownership-file.js';

type Target = { accountId: string; workerName: string; workerId: string };
type Journal = Target & { version: 1 } & ({ state: 'creating' } | { state: 'pending'; widget: TurnstileIdentity });

export type TurnstileOwnership = {
  target: Target;
  proof: TurnstileIdentity | null;
  beginCreation: () => void;
  recordCreation: (raw: { siteKey?: string; name?: string; createdOn?: string }) => TurnstileIdentity;
};

export function ownedTurnstileFromManifest(manifest: CloudflareDeployManifest, worker: { name: string; id: string }): TurnstileIdentity | null {
  const widgets = manifest.resources.filter(entry => entry.type === 'turnstile_widget'
    && !(entry.managed === false && entry.source === 'manual'));
  if (!widgets.length) return null;
  const id = parseWorkerOwnership(manifest.worker.ownership)?.id;
  const proof = widgets.length === 1 && id?.toLowerCase() === worker.id.toLowerCase()
    ? ownedTurnstileIdentity(widgets[0], worker) : null;
  if (!proof) throw new Error('The manifest has an unverified or ambiguous Turnstile widget; names do not grant ownership.');
  return proof;
}

function ensureRegularState(path: string): void {
  try {
    if (!lstatSync(dirname(path)).isDirectory()) throw new Error('Turnstile ownership requires a regular .flarebase directory.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function readJournal(path: string, target: Target): Journal | null {
  ensureRegularState(path);
  const value = readOwnershipJson(path);
  if (value === undefined) return null;
  const raw = value as Journal | null;
  const proof = raw?.state === 'pending' ? parseTurnstileIdentity(raw.widget) : null;
  if (!raw || raw.version !== 1 || raw.accountId !== target.accountId || raw.workerName !== target.workerName
    || raw.workerId !== target.workerId || !((raw.state === 'creating' && Object.keys(raw).length === 5)
      || (raw.state === 'pending' && Object.keys(raw).length === 6 && proof
        && proof.workerId === target.workerId && proof.name === target.workerName + '-captcha'))) {
    throw new Error(`Turnstile ownership record is invalid or belongs to another account or Worker at ${path}.`);
  }
  return raw;
}

function same(a: TurnstileIdentity, b: TurnstileIdentity): boolean {
  return a.siteKey === b.siteKey && a.name === b.name && a.workerId === b.workerId && a.createdOn === b.createdOn;
}

export function openTurnstileOwnership(
  projectDir: string, input: Target, manifest: CloudflareDeployManifest | null, managed: boolean, requireRecorded = false,
): TurnstileOwnership {
  const target = { ...input, accountId: input.accountId.toLowerCase() };
  if (!/^[a-f0-9]{32}$/.test(target.accountId) || !isManagedWorkerName(target.workerName)
    || !parseTurnstileIdentity({ name: target.workerName + '-captcha', siteKey: 'validation',
      workerId: target.workerId, createdOn: '2000-01-01T00:00:00Z' })) throw new Error('Invalid account or Worker for Turnstile.');
  if (manifest && (manifest.accountId.toLowerCase() !== target.accountId || manifest.worker.name !== target.workerName)) {
    throw new Error('Turnstile manifest belongs to another account or Worker.');
  }
  const complete = manifest ? ownedTurnstileFromManifest(manifest, { name: target.workerName, id: target.workerId }) : null;
  const path = join(projectDir, '.flarebase', 'cloudflare-turnstile.pending.json');
  const journal = readJournal(path, target);
  if (!managed && journal) throw new Error('Restore managed CAPTCHA configuration before retrying its pending Turnstile operation.');
  if (journal?.state === 'creating') throw new Error(`Turnstile creation result is unknown at ${path}; no widget will be adopted by name.`);
  if (complete && journal && !same(complete, journal.widget)) throw new Error('Pending and completed Turnstile ownership disagree.');
  const proof = complete ?? journal?.widget ?? null;
  if (managed && requireRecorded && !proof) throw new Error('Cannot resume a published Worker without its Turnstile ownership record.');
  const intent = { ...target, version: 1, state: 'creating' } as const;
  let began = false;
  return {
    target, proof,
    beginCreation() {
      if (!managed || proof || began) throw new Error('Cannot start a second Turnstile creation.');
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      ensureRegularState(path);
      writeExclusive(path, intent);
      syncDirectory(dirname(path));
      syncDirectory(projectDir);
      began = true;
    },
    recordCreation(raw) {
      const widget = parseTurnstileIdentity({
        name: raw.name, siteKey: raw.siteKey, createdOn: raw.createdOn, workerId: target.workerId,
      });
      if (!began || !widget || widget.name !== target.workerName + '-captcha') {
        throw new Error('Turnstile creation did not return a verified site key, name and creation time.');
      }
      writePending(path, { ...intent, state: 'pending', widget });
      began = false;
      return widget;
    },
  };
}

export function turnstileManifestRecord(proof: TurnstileIdentity, hostnames: string[]): CloudflareResourceRecord {
  return {
    type: 'turnstile_widget', name: proof.name, id: proof.siteKey, source: 'created', managed: true,
    metadata: { siteKey: proof.siteKey, hostnames: hostnames.join(','), turnstileOwnership: TURNSTILE_OWNERSHIP_FORMAT,
      turnstileCreatedOn: proof.createdOn, turnstileWorkerId: proof.workerId },
  };
}

export function finalizeTurnstileOwnership(projectDir: string, input: Target, proof?: TurnstileIdentity): void {
  if (!proof) return;
  const target = { ...input, accountId: input.accountId.toLowerCase() };
  const path = join(projectDir, '.flarebase', 'cloudflare-turnstile.pending.json');
  const journal = readJournal(path, target);
  if (!journal) return;
  const manifest = readCloudflareDeployManifest(projectDir);
  const recorded = manifest && manifest.accountId.toLowerCase() === target.accountId && manifest.worker.name === target.workerName
    && ownedTurnstileFromManifest(manifest, { name: target.workerName, id: target.workerId });
  if (journal.state !== 'pending' || !recorded || !same(recorded, proof) || !same(journal.widget, proof)) {
    throw new Error('Cannot clear Turnstile ownership before a matching manifest is written.');
  }
  const fd = openSync(getCloudflareDeployManifestPath(projectDir), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dirname(path));
  unlinkSync(path);
  syncDirectory(dirname(path));
}
