import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { smokeDockerBackup } from './smoke-docker-backup.mjs';

const gitDependency = process.argv[2];
const testDockerBackup = process.argv[3] === '--docker-backup';
if (!gitDependency?.startsWith('git+') || !gitDependency.includes('#')) {
  throw new Error('Usage: node scripts/smoke-git-release.mjs <Git dependency with a version ref> [--docker-backup]');
}

const project = mkdtempSync(join(tmpdir(), 'flarebase-consumer-'));
const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
const opts = { cwd: project, env, stdio: 'inherit' };
let child;
let log = '';

async function stopDev() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'exit');
  process.kill(-child.pid, 'SIGINT');
  if (!await Promise.race([closed.then(() => true), delay(8000, false, { ref: false })])) {
    process.kill(-child.pid, 'SIGKILL');
    await closed;
  }
}

try {
  writeFileSync(join(project, '.npmrc'), 'allow-git=root\n');
  writeFileSync(join(project, 'package.json'), JSON.stringify({
    name: 'flarebase-consumer',
    private: true,
    type: 'module',
    dependencies: { flarebase: gitDependency },
    devDependencies: { react: '19.2.0', 'react-dom': '19.2.0' },
  }));

  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], opts);
  const lockfile = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
  assert.match(lockfile.packages['node_modules/flarebase'].resolved, /#[a-f0-9]{40}$/);
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], opts);
  assert(!existsSync(join(project, 'node_modules/.bin/flarebase')));
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { defineConfig, defineFunction } from 'flarebase';
    import { createClient } from 'flarebase/web';
    import { createAdminClient } from 'flarebase/admin';
    import { createServerClient } from 'flarebase/ssr';
    import { AuthForm } from 'flarebase/auth-ui-react';
    import { run } from 'flarebase/tooling';
    for (const entry of [defineConfig, defineFunction, createClient, createAdminClient, createServerClient, AuthForm]) {
      assert.equal(typeof entry, 'function');
    }
    for (const entry of ['core', 'ssr', 'sdk', 'plugin', 'auth-ui-react/styles.css', 'react-native']) {
      assert(import.meta.resolve('flarebase/' + entry));
    }
    process.exitCode = await run(['init', '--no-dev']);
  `], opts);
  assert(existsSync(join(project, 'Dockerfile')));

  const entry = join(project, 'sdk-smoke.ts');
  writeFileSync(entry, `
    import { defineConfig, defineFunction } from 'flarebase';
    import { createClient } from 'flarebase/web';
    import { createAdminClient } from 'flarebase/admin';
    import { definePlugin } from 'flarebase/plugin';
    export const entries = [defineConfig, defineFunction, createClient, createAdminClient, definePlugin];
  `);
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  execFileSync(process.execPath, [tsc, '--noEmit', '--strict', '--module', 'ESNext',
    '--moduleResolution', 'bundler', '--target', 'ES2022', entry], opts);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { buildSync } from 'esbuild';
    for (const [contents, extra] of [
      ["import { createClient } from 'flarebase/web'; console.log(createClient);", {}],
      ["import { AuthForm } from 'flarebase/auth-ui-react'; console.log(AuthForm);", {}],
      ["import { createClient } from 'flarebase/react-native'; console.log(createClient);", {
        conditions: ['react-native'], external: ['react-native'],
      }],
    ]) {
      const { metafile } = buildSync({
        stdin: { contents, resolveDir: process.cwd() },
        platform: 'browser', bundle: true, write: false, metafile: true,
        ...extra,
      });
      assert(Object.keys(metafile.inputs).every((path) => !path.includes('@flarebase/cli/') && !path.includes('@flarebase/server/')));
    }
  `], opts);

  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));

  child = spawn('npm', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: project,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.once('error', (error) => { log += `${error.message}\n`; });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { log = (log + chunk.toString()).slice(-9000); });
  }

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 35_000;
  let health;
  while (Date.now() < deadline && child.exitCode === null) {
    health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (health?.ok) break;
    await delay(300);
  }
  assert(health?.ok, 'Worker did not become ready');
  assert.equal((await health.json()).status, 'ok');
  for (const path of ['/admin', '/admin/', '/admin/database/tables']) {
    const page = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    assert.equal(page.status, 200, path);
    assert.match(await page.text(), /<title>FlareBase Admin<\/title>/, path);
  }
  const cssAndScripts = await fetch(`${base}/admin/_app/version.json`, { signal: AbortSignal.timeout(3000) });
  assert(cssAndScripts.ok, 'Dashboard assets are missing');
  const example = await fetch(`${base}/api/functions/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(example.status, 200, 'Project function');
  assert.deepEqual(await example.json(), { ok: true });
  console.log('Git install, npm ci, SDK types and browser bundle, Worker and dashboard passed.');
  if (testDockerBackup) {
    await stopDev();
    await smokeDockerBackup(project, env);
  }
} catch (error) {
  if (log) process.stderr.write(log);
  throw error;
} finally {
  await stopDev();
  rmSync(project, { recursive: true, force: true });
}
