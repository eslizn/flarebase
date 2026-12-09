import { randomUUID } from 'node:crypto';
import type { TableConfig } from '@flarebase/shared';
import {
  closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export const PRIMARY_D1_STATE_MARKER = '.flarebase-primary-d1.json';
const stateLeaseFile = '.flarebase-primary-d1-dev.lock';

function inspect(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function checkPrimaryD1State(projectDir: string, stateDir: string, claim: boolean): string {
  const slot = relative(projectDir, stateDir);
  const segments = slot.split(sep);
  if (!slot || isAbsolute(slot) || segments.includes('..')) {
    throw new Error('The single-D1 dev state directory must be inside the project.');
  }
  const project = realpathSync(projectDir);
  let current = project;
  for (const segment of segments) {
    current = join(current, segment);
    if (claim && !inspect(current)) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    if (!inspect(current)?.isDirectory()) {
      throw new Error(`The single-D1 dev state path must be a real directory: ${current}`);
    }
  }
  const marker = join(current, PRIMARY_D1_STATE_MARKER);
  const identity = JSON.stringify({ version: 1, layout: 'single-d1', project, slot }) + '\n';
  const markerStat = inspect(marker);
  if (markerStat) {
    if (!markerStat.isFile() || markerStat.size > 16_384 || readFileSync(marker, 'utf8') !== identity) {
      throw new Error(`Cannot verify the single-D1 dev state ownership: ${stateDir}`);
    }
    return current;
  }
  if (!claim || readdirSync(current).length !== 0) {
    throw new Error(`Cannot reuse unmarked dev state for single D1: ${stateDir}. Choose a fresh --isolated name.`);
  }
  writeFileSync(marker, identity, { flag: 'wx', mode: 0o600 });
  return current;
}

/** Claim an empty project-owned dev state directory, without adopting existing state. */
export function claimPrimaryD1State(projectDir: string, stateDir: string): void {
  checkPrimaryD1State(projectDir, stateDir, true);
}

/** A named state slot must not be shared by dev processes, even on different ports. */
export function acquirePrimaryD1StateLease(projectDir: string, stateDir: string): () => void {
  const root = checkPrimaryD1State(projectDir, stateDir, false);
  const path = join(root, stateLeaseFile);
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`Local DB state is locked by another dev process: ${path}`, { cause: error });
  }
  try {
    const owner = fstatSync(fd);
    const release = () => {
      process.off('exit', release);
      const marker = inspect(path);
      if (marker?.dev === owner.dev && marker.ino === owner.ino) unlinkSync(path);
    };
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid }) + '\n', 'utf8');
    } catch (error) {
      release();
      throw error;
    }
    process.once('exit', release);
    return release;
  } finally {
    closeSync(fd);
  }
}

/**
 * Compare a newly staged catalog to the one recorded for the same leased dev slot.
 * DO table names are storage identities; ordinary D1 editing remains unchanged.
 */
export function planLocalTableStorage(
  projectDir: string, stateDir: string, tables: Record<string, TableConfig>,
): () => void {
  const root = checkPrimaryD1State(projectDir, stateDir, false);
  const path = join(root, '.flarebase-table-storage.json');
  const stat = inspect(path);
  const next = Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, table.storage ?? 'd1']));
  if (stat) {
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error('Invalid local table storage record.');
    const prior: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!prior || typeof prior !== 'object' || Array.isArray(prior)) throw new Error('Invalid local table storage record.');
    for (const [name, storage] of Object.entries(prior)) {
      if (storage !== 'do' && storage !== 'd1') throw new Error('Invalid local table storage record.');
      if ((!Object.hasOwn(next, name) && storage === 'do')
        || (Object.hasOwn(next, name) && storage !== next[name])) {
        throw new Error(`Cannot change the storage identity of table '${name}' in this dev slot. Restore its configuration or choose a fresh --isolated name.`);
      }
    }
    if (JSON.stringify(prior) === JSON.stringify(next)) return () => {};
  }
  return () => {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, path);
    } finally {
      if (inspect(temporary)) unlinkSync(temporary);
    }
  };
}

/** Move only the verified local D1 store aside; leave KV, R2, DO, and old layouts alone. */
export function resetPrimaryD1State(projectDir: string, stateDir: string): string | undefined {
  const release = acquirePrimaryD1StateLease(projectDir, stateDir);
  try {
    const root = checkPrimaryD1State(projectDir, stateDir, false);
    const layout = join(root, 'v3');
    const layoutInfo = inspect(layout);
    if (!layoutInfo) return undefined;
    if (!layoutInfo.isDirectory()) throw new Error('The local Miniflare v3 state must be a real directory.');
    const d1 = join(layout, 'd1');
    const d1Info = inspect(d1);
    if (!d1Info) return undefined;
    if (!d1Info.isDirectory()) throw new Error('The local D1 store must be a real directory.');

    const recovery = mkdtempSync(join(root, '.flarebase-d1-reset-'));
    const archived = join(recovery, 'd1');
    try {
      renameSync(d1, archived);
      return archived;
    } catch (error) {
      rmdirSync(recovery);
      throw error;
    }
  } finally {
    release();
  }
}
