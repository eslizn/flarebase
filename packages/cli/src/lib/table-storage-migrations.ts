import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TABLE_STORAGE_MIGRATION_TAG } from './deploy-shared.js';
import { readLocalWranglerConfig } from './wrangler.js';

interface Target {
  accountId: string;
  workerName: string;
  workerId: string;
}

interface MigrationOrder extends Target {
  version: 1;
  tags: string[];
}

function pathFor(projectDir: string): string {
  return join(projectDir, '.flarebase', 'table-storage-migrations.json');
}

function validTags(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 512
    && value.every(tag => typeof tag === 'string' && tag.trim().length > 0 && tag.length <= 256)
    && new Set(value).size === value.length && value.includes(TABLE_STORAGE_MIGRATION_TAG);
}

export function loadTableStorageMigrationOrder(projectDir: string, workerName: string): MigrationOrder | null {
  const path = pathFor(projectDir);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Invalid table storage migration order file.');
  const state: Partial<MigrationOrder> | null = JSON.parse(readFileSync(path, 'utf8'));
  if (!state || state.version !== 1 || state.workerName !== workerName
    || typeof state.accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(state.accountId)
    || typeof state.workerId !== 'string' || !/^[0-9a-f-]{32,36}$/i.test(state.workerId)
    || !validTags(state.tags)) {
    throw new Error('Invalid or mismatched table storage migration order; restore the verified deployment record.');
  }
  return state as MigrationOrder;
}

function ownedMigrationOrder(projectDir: string, target: Target): MigrationOrder | null {
  const order = loadTableStorageMigrationOrder(projectDir, target.workerName);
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

export function verifyStagedMigrationBase(wranglerPath: string, publishedTag: string): void {
  const { rawConfig } = readLocalWranglerConfig(wranglerPath);
  const tags = rawConfig.migrations?.map((migration: { tag: string }) => migration.tag) ?? [];
  if (!validTags(tags) || !tags.includes(publishedTag)) {
    throw new Error(`The published Worker migration tag '${publishedTag}' is missing from the staged Wrangler prefix. Restore it before deploying DO tables.`);
  }
}

/** Retain the exact planned prefix before upload, even if the upload result is unknown. */
export function persistTableStorageMigrationOrder(projectDir: string, target: Target, wranglerPath: string): void {
  const prior = ownedMigrationOrder(projectDir, target);
  const { rawConfig } = readLocalWranglerConfig(wranglerPath);
  const tags = rawConfig.migrations?.map((migration: { tag: string }) => migration.tag) ?? [];
  if (!tags.includes(TABLE_STORAGE_MIGRATION_TAG) && !prior) return;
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
