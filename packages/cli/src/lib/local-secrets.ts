import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Upsert `values` into an env file while preserving existing comments,
 * ordering, and unrelated keys. Existing keys are patched in place; new keys
 * are appended. Only creates the file (with `comment` header) if it is missing.
 */
export function upsertEnvFile(filePath: string, values: Record<string, string>, comment: string): void {
  const exists = existsSync(filePath);
  const raw = exists ? readFileSync(filePath, 'utf-8') : '';
  const remaining: Record<string, string> = { ...values };

  const hadTrailingNewline = raw.endsWith('\n');
  const lines = raw.length > 0 ? raw.replace(/\n$/, '').split('\n') : [];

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
  writeFileSync(filePath, content, 'utf-8');
  chmodSync(filePath, 0o600);
}

export function upsertEnvValue(
  filePath: string,
  key: string,
  value: string,
  headerComment: string,
): void {
  if (!existsSync(filePath)) {
    const freshContent = [headerComment, '', `${key}=${value}`, ''].join('\n');
    writeFileSync(filePath, freshContent, 'utf-8');
    chmodSync(filePath, 0o600);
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
  writeFileSync(filePath, updatedLines.join('\n'), 'utf-8');
  chmodSync(filePath, 0o600);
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

  writeFileSync(filePath, updatedLines.join('\n'), 'utf-8');
  chmodSync(filePath, 0o600);
}
