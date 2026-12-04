import { lstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

/** An omitted option means no file. Never search the project directory. */
export function readExplicitEnvFile(filePath?: string): Record<string, string> {
  if (filePath === undefined) return {};
  const path = resolve(filePath);
  if (basename(path) === '.env.example') {
    throw new Error('Copy .env.example to a private file before using --env-file.');
  }
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`--env-file must point to an existing regular file: ${path}`);
  }
  return Object.fromEntries(
    readFileSync(path, 'utf-8').split(/\r?\n/).flatMap((line) => {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
      if (!match) return [];
      const value = match[2].trim();
      const quoted = value.length >= 2 && (value.startsWith('"') && value.endsWith('"')
        || value.startsWith("'") && value.endsWith("'"));
      return [[match[1], quoted ? value.slice(1, -1) : value]];
    }),
  );
}
