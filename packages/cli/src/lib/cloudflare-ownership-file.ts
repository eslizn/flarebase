import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function syncDirectory(directory: string): void {
  // Windows does not support opening directories as ordinary fsync handles.
  if (process.platform === 'win32') return;
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeExclusive(path: string, journal: object): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(journal, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writePending(path: string, journal: object): void {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeExclusive(temp, journal);
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** Read a bounded regular ownership file, returning undefined only for absence. */
export function readOwnershipJson(path: string): unknown {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) throw new Error('Not a regular file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid ownership file size');
    return JSON.parse(readFileSync(fd, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && fd === undefined) return undefined;
    throw new Error(`Cannot read ownership file at ${path}.`, { cause: error });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
