import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));

/** Build these packages and their workspace dependencies, once in topological order. */
export function buildWorkspace(packages = []) {
  if (packages.some((name) => !/^@flarebase\/[a-z][a-z0-9-]*$/.test(name))) {
    throw new Error('Usage: pnpm build [@flarebase/package ...]');
  }
  const filters = packages.length
    ? [...new Set(packages)].flatMap((name) => ['--filter', `${name}...`])
    : ['--filter', '@flarebase/*'];
  const args = ['-r', ...filters, '--fail-if-no-match', '--if-present', 'run', 'build'];
  const pnpm = process.env.npm_execpath;
  const invokedWithPnpm = pnpm && /^pnpm\.(?:cjs|mjs|js)$/.test(basename(pnpm));
  execFileSync(invokedWithPnpm ? process.execPath : 'pnpm', invokedWithPnpm ? [pnpm, ...args] : args, {
    cwd: repository,
    stdio: 'inherit',
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  buildWorkspace(process.argv.slice(2));
}
