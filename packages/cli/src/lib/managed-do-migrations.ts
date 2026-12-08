import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MANAGED_DO_MIGRATION_TAGS } from './deploy-shared.js';
import { readLocalWranglerConfig } from './wrangler.js';

interface Target {
  accountId: string;
  workerName: string;
  workerId: string;
}

export interface ManagedDoMigrationOrder extends Target {
  version: 1;
  tags: string[];
}

function pathFor(projectDir: string): string {
  // Retain the existing filename so deployments recorded prior to ActorDO
  // continue reading and updating the same migration prefix ledger seamlessly.
  return join(projectDir, '.flarebase', 'table-storage-migrations.json');
}

function hasManagedDoTag(tags: readonly string[]): boolean {
  return tags.some((tag) => MANAGED_DO_MIGRATION_TAGS.has(tag));
}

function validTags(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 512
    && value.every(tag => typeof tag === 'string' && tag.trim().length > 0 && tag.length <= 256)
    && new Set(value).size === value.length && hasManagedDoTag(value);
}

export function loadManagedDoMigrationOrder(
  projectDir: string,
  workerName: string,
): ManagedDoMigrationOrder | null {
  const path = pathFor(projectDir);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Invalid managed DO migration order file.');
  const state: Partial<ManagedDoMigrationOrder> | null = JSON.parse(readFileSync(path, 'utf8'));
  if (!state || state.version !== 1 || state.workerName !== workerName
    || typeof state.accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(state.accountId)
    || typeof state.workerId !== 'string' || !/^[0-9a-f-]{32,36}$/i.test(state.workerId)
    || !validTags(state.tags)) {
    throw new Error('Invalid or mismatched table storage migration order; restore the verified deployment record.');
  }
  return state as ManagedDoMigrationOrder;
}

function ownedMigrationOrder(projectDir: string, target: Target): ManagedDoMigrationOrder | null {
  const order = loadManagedDoMigrationOrder(projectDir, target.workerName);
  if (order && (order.accountId !== target.accountId || order.workerId !== target.workerId)) {
    throw new Error('Table storage migration order belongs to a different Cloudflare Worker.');
  }
  return order;
}

/** Validate before remote deletion and re-check before retiring the local record. */
export function planMigrationOrderCleanup(projectDir: string, target: Target): () => void {
  const order = ownedMigrationOrder(projectDir, target);
  return () => {
    if (order && ownedMigrationOrder(projectDir, target)) rmSync(pathFor(projectDir));
  };
}

export function hasStagedManagedDoMigrations(wranglerPath: string): boolean {
  const { rawConfig } = readLocalWranglerConfig(wranglerPath);
  const tags = rawConfig.migrations?.map((migration: { tag: string }) => migration.tag) ?? [];
  return hasManagedDoTag(tags);
}

export function verifyStagedMigrationBase(wranglerPath: string, publishedTag: string): void {
  const { rawConfig } = readLocalWranglerConfig(wranglerPath);
  const tags = rawConfig.migrations?.map((migration: { tag: string }) => migration.tag) ?? [];
  if (!validTags(tags) || !tags.includes(publishedTag)) {
    throw new Error(`The published Worker migration tag '${publishedTag}' is missing from the staged Wrangler prefix. Restore it before deploying managed Durable Objects.`);
  }
}

/** Retain the exact planned prefix before upload, even if the upload result is unknown. */
export function persistManagedDoMigrationOrder(
  projectDir: string,
  target: Target,
  wranglerPath: string,
): void {
  const prior = ownedMigrationOrder(projectDir, target);
  const { rawConfig } = readLocalWranglerConfig(wranglerPath);
  const tags = rawConfig.migrations?.map((migration: { tag: string }) => migration.tag) ?? [];
  if (!hasManagedDoTag(tags) && !prior) return;
  if (!validTags(tags) || prior?.tags.some((tag, index) => tags[index] !== tag)) {
    throw new Error('The staged Wrangler config does not preserve the recorded table storage migration order.');
  }
  if (prior?.tags.length === tags.length) return;
  const path = pathFor(projectDir);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ ...target, version: 1, tags }) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Backward-compatible aliases
export const loadTableStorageMigrationOrder = loadManagedDoMigrationOrder;
export const persistTableStorageMigrationOrder = persistManagedDoMigrationOrder;
