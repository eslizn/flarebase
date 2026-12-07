import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveTsxCommand } from '../src/lib/node-tools.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsx = resolveTsxCommand();

describe('CLI entrypoint agent mode', () => {
  it.each([['export'], ['backup', 'restore'], ['migrate'], ['neon'], ['build-app']])('does not register the retired %s command', (...args) => {
    const result = spawnSync(tsx.command, [
      ...tsx.argsPrefix, 'src/index.ts', '--json', '--non-interactive', ...args,
    ], {
      cwd: packageDir,
      encoding: 'utf-8',
      env: { ...process.env, NO_COLOR: '1' },
      stdio: 'pipe',
      ...(/\.cmd$/i.test(tsx.command) ? { shell: true as const } : {}),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(`unknown command '${args[0]}'`);
  });
});
