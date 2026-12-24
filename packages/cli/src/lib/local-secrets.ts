import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors for transient temp files.
    }
    throw error;
  }
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateEnvEntry(key: string, value: string): void {
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid environment variable key '${key}'.`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Environment variable '${key}' must not contain newline or NUL characters.`);
  }
}

/**
 * Upsert `values` into an env file while preserving existing comments,
 * ordering, and unrelated keys. Existing keys are patched in place; new keys
 * are appended. Only creates the file (with `comment` header) if it is missing.
 */
export function upsertEnvFile(filePath: string, values: Record<string, string>, comment: string): void {
  for (const [key, value] of Object.entries(values)) {
    validateEnvEntry(key, value);
  }
  const exists = existsSync(filePath);
  const raw = exists ? readFileSync(filePath, 'utf-8') : '';
  const remaining: Record<string, string> = { ...values };

  const hadTrailingNewline = raw.endsWith('\n');
  const lines = raw.length > 0 ? raw.replace(/\r?\n$/, '').split(/\r?\n/) : [];

  const patched = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const key = trimmed.slice(0, eqIdx).trim();
    if (Object.prototype.hasOwnProperty.call(remaining, key)) {
      const value = remaining[key];
      delete remaining[key];
      return `${key}=${value}`;
    }
    return line;
  });

  if (!exists && patched.length === 0) {
    patched.push(comment);
  }

  for (const [key, value] of Object.entries(remaining)) {
    patched.push(`${key}=${value}`);
  }

  const content = patched.join('\n') + (patched.length > 0 || hadTrailingNewline ? '\n' : '');
  writePrivateFileAtomic(filePath, content);
}

export function upsertEnvValue(
  filePath: string,
  key: string,
  value: string,
  headerComment: string,
): void {
  validateEnvEntry(key, value);
  if (!existsSync(filePath)) {
    const freshContent = [headerComment, '', `${key}=${value}`, ''].join('\n');
    writePrivateFileAtomic(filePath, freshContent);
    return;
  }

  const lines = readFileSync(filePath, 'utf-8').split(/\r?\n/);
  const updatedLines: string[] = [];
  let replaced = false;

  for (const line of lines) {
    const separator = line.indexOf('=');
    if (separator !== -1 && line.slice(0, separator).trim() === key) {
      if (!replaced) {
        updatedLines.push(`${key}=${value}`);
        replaced = true;
      }
      continue;
    }
    updatedLines.push(line);
  }

  if (!replaced) {
    while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
      updatedLines.pop();
    }
    if (updatedLines.length > 0) updatedLines.push('');
    updatedLines.push(`${key}=${value}`);
  }

  updatedLines.push('');
  writePrivateFileAtomic(filePath, updatedLines.join('\n'));
}

export function removeEnvValue(filePath: string, key: string): void {
  if (!existsSync(filePath)) return;

  const lines = readFileSync(filePath, 'utf-8').split(/\r?\n/);
  const updatedLines: string[] = [];
  let removed = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      updatedLines.push(line);
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) {
      updatedLines.push(line);
      continue;
    }

    const existingKey = line.slice(0, eqIdx).trim();
    if (existingKey === key) {
      removed = true;
      continue;
    }

    updatedLines.push(line);
  }

  if (!removed) return;

  while (updatedLines.length > 1 && updatedLines[updatedLines.length - 1] === '' && updatedLines[updatedLines.length - 2] === '') {
    updatedLines.pop();
  }
  if (updatedLines.length === 0 || updatedLines[updatedLines.length - 1] !== '') {
    updatedLines.push('');
  }

  writePrivateFileAtomic(filePath, updatedLines.join('\n'));
}
