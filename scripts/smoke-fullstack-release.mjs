import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const arg = process.argv[2];
if (!arg) throw new Error('Usage: node scripts/smoke-fullstack-release.mjs <candidate-tarball>');
const spec = `file:${resolve(arg)}`;
const root = mkdtempSync(join(tmpdir(), 'flarebase-fullstack-smoke-'));
const project = join(root, 'sample-product');
const api = join(project, 'apps/api');
const web = join(project, 'apps/web');
const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', FLAREBASE_TELEMETRY_DISABLED: '1' };
for (const key of [
  'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_ACCOUNT_ID',
  'FLAREBASE_SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET', 'SERVICE_KEY',
]) delete env[key];
const opts = (cwd) => ({ cwd, env, stdio: 'inherit', timeout: 120_000 });
let dev;

async function stop() {
  if (!dev?.pid || dev.exitCode !== null || dev.signalCode !== null) return;
  const exited = once(dev, 'exit');
  dev.kill('SIGTERM');
  if (!await Promise.race([exited.then(() => true), delay(10_000, false, { ref: false })])) {
    dev.kill('SIGKILL');
    await exited;
    throw new Error('Full-stack dev did not stop after SIGTERM.');
  }
}

async function getPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((res, rej) => server.close((err) => err ? rej(err) : res()));
  return String(port);
}

async function assertStopped(port) {
  for (let attempts = 0; attempts < 30; attempts++) {
    const accepting = await new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (!accepting) return;
    await delay(100);
  }
  throw new Error(`Dev stopped but left port ${port} open.`);
}

async function awaitHttp(path, port) {
  const url = `http://127.0.0.1:${port}${path}`;
  for (let attempts = 0; attempts < 120; attempts++) {
    if (dev.exitCode !== null || dev.signalCode !== null) throw new Error(`Dev exited before ${url} responded.`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (response.ok) return response;
      await response.body?.cancel();
    } catch {
      // Vite or Wrangler is still starting; 5xx from the proxy is also transient.
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

try {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, dependencies: { '@eslizn/flarebase': spec } }));
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], opts(root));
  const init = "import { run } from '@eslizn/flarebase/tooling'; process.exitCode = await run(['init', process.argv[1], '--fullstack']);";
  execFileSync(process.execPath, ['--input-type=module', '-e', init, project], opts(root));
  const wrangler = join(api, 'wrangler.toml');
  const originalWrangler = readFileSync(wrangler, 'utf8');
  assert.match(originalWrangler, /^name = "sample-product"$/m);
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', init, project], {
    ...opts(root), stdio: 'pipe',
  }), /requires a new or empty directory/);
  assert.equal(readFileSync(wrangler, 'utf8'), originalWrangler);
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], opts(project));
  assert(!existsSync(join(web, 'dist')));

  env.FLAREBASE_API_PORT = await getPort();
  do { env.FLAREBASE_WEB_PORT = await getPort(); } while (env.FLAREBASE_API_PORT === env.FLAREBASE_WEB_PORT);
  dev = spawn(process.execPath, ['scripts/workspace.mjs', 'dev'], { cwd: project, env, stdio: 'inherit' });
  assert.match(await (await awaitHttp('/', env.FLAREBASE_WEB_PORT)).text(), /FlareBase full-stack/);
  const health = await awaitHttp('/api/health', env.FLAREBASE_WEB_PORT);
  assert.match(health.headers.get('content-type'), /json/);
  assert.deepEqual((await health.json()).status, 'ok');
  const admin = await awaitHttp('/admin/', env.FLAREBASE_WEB_PORT);
  assert.match(await admin.text(), /<html|<!doctype html/i);
  assert(!existsSync(join(web, 'dist')));
  console.log('Clean dev: Vite, proxied API and /admin work without a business frontend build.');
  await stop();
  await Promise.all([assertStopped(env.FLAREBASE_WEB_PORT), assertStopped(env.FLAREBASE_API_PORT)]);

  // Verify the root scripts, not just their underlying JS helpers.
  execFileSync('npm', ['run', 'build'], opts(project));
  assert(statSync(join(api, '.flarebase/build/worker.multipart')).size > 0, 'Wrangler did not emit a Worker upload payload.');
  const deploy = execFileSync('npm', ['run', 'deploy', '--', '--dry-run', '--json'], {
    ...opts(project), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const plan = JSON.parse(deploy.trim().split('\n').at(-1));
  assert.equal(plan.status, 'dry-run');
  assert.equal(plan.frontend.enabled, true);
  assert.equal(plan.admin.enabled, true);
  const assets = join(plan.bundleDir, '.flarebase/runtime/server/app-assets');
  assert.match(readFileSync(join(assets, 'index.html'), 'utf8'), /FlareBase full-stack/);
  assert(existsSync(join(assets, 'admin/index.html')));
  assert(!existsSync(join(api, '.flarebase/cloudflare-deploy-manifest.json')));
  assert.equal(readFileSync(wrangler, 'utf8'), originalWrangler);

  // Keep the old dist around and force the new Vite build to fail.
  const apiEntry = join(api, 'scripts/flarebase.mjs');
  renameSync(apiEntry, `${apiEntry}.real`);
  const stamp = join(project, 'entered-deploy');
  writeFileSync(apiEntry, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(stamp)}, 'unexpected');`);
  writeFileSync(join(web, 'src/main.js'), 'const = broken;');
  assert.throws(() => execFileSync('npm', ['run', 'deploy', '--', '--dry-run'], { ...opts(project), stdio: 'pipe' }));
  assert(!existsSync(stamp), 'Failed to build Web but still entered deploy.');
  console.log('Full-stack candidate verified: scaffold guard, clean dev, static assets, no publishing, and fail-stop deploy.');
} finally {
  try { await stop(); } finally { rmSync(root, { recursive: true, force: true }); }
}
