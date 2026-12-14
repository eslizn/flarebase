import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = join(root, 'apps/web');
const api = join(root, 'apps/api');
const [command, ...args] = process.argv.slice(2);
const apiEntry = join(api, 'scripts/flarebase.mjs');
function packageBin(directory, name) {
  const manifest = createRequire(join(directory, 'package.json')).resolve(`${name}/package.json`);
  return join(dirname(manifest), JSON.parse(readFileSync(manifest, 'utf8')).bin[name]);
}

const vite = packageBin(web, 'vite');

function readPort(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`${name} must be a port between 1 and 65535.`);
  }
  return String(Number(value));
}

function absoluteEnvFile(options) {
  const normalized = [];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (arg === '--env-file' || arg.startsWith('--env-file=')) {
      const file = arg === '--env-file' ? options[++i] : arg.slice('--env-file='.length);
      if (!file || (arg === '--env-file' && file.startsWith('-'))) throw new Error('--env-file requires a path.');
      normalized.push('--env-file', resolve(root, file));
    } else {
      normalized.push(arg);
    }
  }
  return normalized;
}

function localEnvFile() {
  const directory = join(api, '.flarebase');
  const file = join(directory, 'fullstack-dev.env');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    const data = ['JWT_USER_SECRET', 'JWT_ADMIN_SECRET', 'SERVICE_KEY']
      .map((key) => `${key}=${randomBytes(32).toString('hex')}\n`).join('');
    writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return file;
}

function start(entry, options, cwd, env = process.env, detached = false) {
  const child = spawn(process.execPath, [entry, ...options], { cwd, env, stdio: 'inherit', detached });
  const done = new Promise((resolve) => {
    child.once('error', (error) => {
      console.error(error.message);
      resolve(1);
    });
    child.once('exit', (code) => resolve(code ?? 1));
  });
  return { child, done };
}

function terminate(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch (error) {
    if (process.platform !== 'win32' && error.code !== 'ESRCH') throw error;
  }
}

async function waitForWorker(port, signal) {
  const url = `http://127.0.0.1:${port}/api/health`;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await globalThis.fetch(url, {
        signal: globalThis.AbortSignal.any([signal, globalThis.AbortSignal.timeout(1_000)]),
      });
      const { ok } = response;
      await response.body?.cancel();
      if (ok) return true;
    } catch {
      // The process can be alive while Wrangler is still assembling the Worker.
    }
    await delay(300, undefined, { signal });
  }
  throw new Error(`Worker did not become ready at ${url}.`);
}

async function dev(options) {
  if (options.some((arg, i) => arg !== '--env-file' && options[i - 1] !== '--env-file') || options.length > 2) {
    throw new Error('Usage: npm run dev [-- --env-file <path>]. Set FLAREBASE_API_PORT or FLAREBASE_WEB_PORT to change ports.');
  }
  const apiPort = readPort('FLAREBASE_API_PORT', '8787');
  const webPort = readPort('FLAREBASE_WEB_PORT', '5173');
  if (apiPort === webPort) throw new Error('Choose distinct API and Web ports.');
  const apiOptions = options.length ? options : ['--env-file', localEnvFile()];
  const group = process.platform !== 'win32';
  let interrupt;
  const stopped = new Promise((resolve) => { interrupt = resolve; });
  const stop = () => interrupt(0);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const processes = [];
  const readiness = new globalThis.AbortController();
  try {
    const backend = start(apiEntry, ['dev', '--no-frontend', '--host', '127.0.0.1', '--port', apiPort, ...apiOptions], api, process.env, group);
    processes.push(backend);
    const ready = await Promise.race([stopped, backend.done, waitForWorker(apiPort, readiness.signal)]);
    if (ready !== true) return ready;
    processes.push(start(vite, ['--host', '127.0.0.1', '--strictPort', '--port', webPort], web, { ...process.env, FLAREBASE_API_PORT: apiPort }, group));
    const code = await Promise.race([stopped, ...processes.map(({ done }) => done)]);
    return code;
  } finally {
    readiness.abort();
    for (const { child } of processes) terminate(child, 'SIGTERM');
    const done = Promise.all(processes.map((process) => process.done));
    if (!await Promise.race([done.then(() => true), delay(5000, false, { ref: false })])) {
      for (const { child } of processes) terminate(child, 'SIGKILL');
      await done;
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function build(options) {
  const webResult = await start(vite, ['build', '--emptyOutDir'], web).done;
  if (webResult !== 0) return webResult;

  if (options.some((arg, i) => arg !== '--env-file' && options[i - 1] !== '--env-file') || options.length > 2) {
    throw new Error('Usage: npm run build [-- --env-file <path>].');
  }
  const plan = spawnSync(process.execPath, [apiEntry, 'deploy', '--dry-run', '--json', ...options], {
    cwd: api, encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'],
  });
  if (plan.error) throw plan.error;
  if (plan.status !== 0) {
    if (plan.stdout) console.error(plan.stdout.trimEnd());
    return plan.status ?? 1;
  }
  const result = JSON.parse(plan.stdout.trim().split('\n').at(-1));
  if (result.status !== 'dry-run' || !result.bundleDir) throw new Error('Expected a local deploy bundle.');

  // Wrangler compiles the prepared Worker without contacting the deployment API.
  return await start(packageBin(api, 'wrangler'), [
    'deploy', '--dry-run', '--no-autoconfig', '--config', join(result.bundleDir, 'wrangler.toml'),
    '--outfile', join(api, '.flarebase', 'build', 'worker.multipart'),
  ], api, { ...process.env, WRANGLER_SEND_METRICS: 'false' }).done;
}

const options = absoluteEnvFile(args);
switch (command) {
  case 'dev':
    process.exitCode = await dev(options);
    break;
  case 'build':
    process.exitCode = await build(options);
    break;
  case 'deploy': {
    const status = await start(vite, ['build', '--emptyOutDir'], web).done;
    process.exitCode = status || await start(apiEntry, ['deploy', ...options], api).done;
    break;
  }
  default:
    throw new Error('Usage: npm run dev, build, or deploy');
}
