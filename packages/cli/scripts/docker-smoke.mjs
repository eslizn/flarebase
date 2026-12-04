import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, '..');
const repoRoot = resolve(packageDir, '..', '..');
const cliEntry = resolve(packageDir, 'dist', 'index.js');
const dockerfileSource = resolve(repoRoot, 'Dockerfile');
const cleanupTasks = [];
const DOCKER_BUILD_TIMEOUT_MS = 10 * 60_000;

function log(message) {
  process.stdout.write(`${message}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf-8',
    stdio: options.capture === false ? 'inherit' : 'pipe',
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout ?? 300_000,
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(output || `${command} ${args.join(' ')} failed with status ${result.status ?? 'unknown'}`);
  }

  return result.stdout ?? '';
}

function isDockerResponsive() {
  try {
    execFileSync('docker', ['info', '--format', '{{json .ServerVersion}}'], {
      stdio: 'ignore',
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function runExpectFailure(command, args, expected, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 60_000 });
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
  if (result.error) throw result.error;
  ensure(result.status === 1 && expected.test(output), `Expected rejection (${expected}); exit ${result.status}: ${output}`);
  log(`Observed rejection (exit ${result.status}): ${expected.source}`);
}

function smokeFetch(url, options = {}) {
  // Do not reuse a pooled socket from the container that last owned this port.
  const headers = new Headers(options.headers);
  headers.set('connection', 'close');
  return fetch(url, { ...options, headers, signal: options.signal ?? AbortSignal.timeout(20_000) });
}

async function waitForHttp(url, predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const response = await smokeFetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(3_000),
      });
      if (await predicate(response)) {
        return response;
      }
    } catch {
      // Service still starting.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  }

  throw new Error(`Timed out waiting for ${url}`);
}

function allocatePort(start = 48787, attempts = 50) {
  for (let index = 0; index < attempts; index += 1) {
    const candidate = start + index;
    try {
      execFileSync('python3', ['-c', `import socket; s=socket.socket(); s.bind(("127.0.0.1", ${candidate})); s.close()`], {
        stdio: 'ignore',
        timeout: 3_000,
      });
      return candidate;
    } catch {
      continue;
    }
  }

  throw new Error('Could not allocate a free localhost port for docker smoke test.');
}

function cleanup() {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop();
    try {
      task?.();
    } catch {
      // best-effort cleanup
    }
  }
}

function readDockerLogs(containerName) {
  try {
    return execFileSync('docker', ['logs', containerName], {
      encoding: 'utf-8',
      timeout: 20_000,
    }).trim();
  } catch (error) {
    const stdout = typeof error?.stdout === 'string'
      ? error.stdout
      : Buffer.isBuffer(error?.stdout)
        ? error.stdout.toString('utf-8')
        : '';
    const stderr = typeof error?.stderr === 'string'
      ? error.stderr
      : Buffer.isBuffer(error?.stderr)
        ? error.stderr.toString('utf-8')
        : '';
    return [stdout, stderr].filter(Boolean).join('\n').trim();
  }
}

function readDockerInspect(containerName) {
  try {
    return execFileSync(
      'docker',
      ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', containerName],
      {
        encoding: 'utf-8',
        timeout: 20_000,
      },
    ).trim();
  } catch (error) {
    const stdout = typeof error?.stdout === 'string'
      ? error.stdout
      : Buffer.isBuffer(error?.stdout)
        ? error.stdout.toString('utf-8')
        : '';
    const stderr = typeof error?.stderr === 'string'
      ? error.stderr
      : Buffer.isBuffer(error?.stderr)
        ? error.stderr.toString('utf-8')
        : '';
    return [stdout, stderr].filter(Boolean).join('\n').trim();
  }
}

async function main() {
  const skipIfUnavailable = process.argv.includes('--skip-if-unavailable')
    || process.env.FLAREBASE_SKIP_DOCKER_SMOKE_IF_UNAVAILABLE === '1';
  const keepImage = process.argv.includes('--keep-image')
    || process.env.FLAREBASE_KEEP_DOCKER_SMOKE_IMAGE === '1';

  if (!isDockerResponsive()) {
    if (skipIfUnavailable) {
      log('Skipping docker smoke test because the Docker daemon is not responding.');
      return;
    }
    throw new Error('Docker daemon is not responding.');
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'flarebase-docker-smoke-'));
  cleanupTasks.push(() => rmSync(tempRoot, { recursive: true, force: true }));

  const projectDir = join(tempRoot, 'app');
  const smokeEnvValue = 'FlareBase Docker runtime smoke\n"quoted value" with $dollar';
  mkdirSync(join(projectDir, 'functions'), { recursive: true });
  mkdirSync(join(projectDir, 'src'), { recursive: true });
  mkdirSync(join(projectDir, 'web', 'dist'), { recursive: true });

  const { buildDefaultWranglerToml } = await import('../dist/lib/runtime-scaffold.js');
  const wranglerConfig = buildDefaultWranglerToml(undefined, 'flarebase-docker-smoke')
    .replace(/^main = .*$/m, 'main = "src/worker.ts"')
    .replace('[durable_objects]\nbindings = [', '[durable_objects]\nbindings = [\n  { name = "SMOKE_ROOM", class_name = "SmokeRoom" },');
  writeFileSync(join(projectDir, 'wrangler.toml'), `${wranglerConfig}
[[migrations]]
tag = "smoke-room-v1"
new_sqlite_classes = ["SmokeRoom"]
`);
  writeFileSync(join(projectDir, 'src', 'worker.ts'), `
import flarebase from '../.flarebase/runtime/server/src/index.js';
export * from '../.flarebase/runtime/server/src/index.js';
export { SmokeRoom } from './smoke-room.js';

export default {
  ...flarebase,
  async fetch(request, env, ctx) {
    const pathname = new URL(request.url).pathname;
    const room = env.SMOKE_ROOM.get(env.SMOKE_ROOM.idFromName('smoke'));
    if (pathname === '/api/v1/smoke-room') return room.fetch(request);

    const response = await flarebase.fetch(request, env, ctx);
    if (pathname === '/__flarebase/internal/self-host/ready' && response.ok) {
      const recovered = await room.fetch('http://smoke-room/recover', { method: 'POST' });
      if (!recovered.ok) return recovered;
    }
    return response;
  },
};
`);
  writeFileSync(join(projectDir, 'src', 'smoke-room.ts'), `
import { DurableObject } from 'cloudflare:workers';

export class SmokeRoom extends DurableObject {
  async fetch(request) {
    const storage = this.ctx.storage;
    if (request.method === 'POST') {
      if (new URL(request.url).pathname === '/recover') {
        const deadline = await storage.get('deadline');
        if (deadline && deadline <= Date.now()) await this.alarm();
        else if (deadline) await storage.setAlarm(deadline + 1);
      } else {
        const deadline = Date.now() + 8_000;
        await storage.transaction(async transaction => {
          await transaction.put({ deadline, timedOut: 0 });
          await transaction.setAlarm(deadline);
        });
      }
    }
    return Response.json({
      deadline: await storage.get('deadline'),
      timedOut: await storage.get('timedOut'),
    });
  }

  async alarm() {
    await this.ctx.storage.transaction(async transaction => {
      const deadline = await transaction.get('deadline');
      if (!deadline || deadline > Date.now()) return;
      await transaction.delete('deadline');
      await transaction.put('timedOut', (await transaction.get('timedOut')) + 1);
    });
  }
}
`);

  writeFileSync(
    join(projectDir, 'flarebase.config.ts'),
    `import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  release: true,
  serviceKeys: {
    keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }],
  },
  database: {
    tables: {
      checks: { schema: { marker: { type: 'string', required: true } } },
      do_checks: { storage: 'do', schema: { marker: { type: 'string', required: true } }, fts: ['marker'] },
      other_do_checks: { storage: 'do', schema: { marker: { type: 'string', required: true } } },
    },
  },
  storage: { buckets: { smokefiles: {} } },
  frontend: {
    directory: './web/dist',
    spaFallback: true,
  },
  auth: {
    anonymousAuth: true,
    access: {
      signInAnonymous: (_input, ctx) => ctx.ip === '::1' || ctx.ip?.startsWith('127.') === true,
    },
  },
});
`,
    'utf-8',
  );
  writeFileSync(
    join(projectDir, 'functions', 'hello.ts'),
    `export async function GET({ admin }) {
  const { items } = await admin.table('checks').getList();
  const { items: durable } = await admin.table('do_checks').getList();
  const { items: other } = await admin.table('other_do_checks').getList();
  return Response.json({
    envMatches: process.env.FLAREBASE_DOCKER_SMOKE === ${JSON.stringify(smokeEnvValue)},
    volumeIdentityIsPrivate: process.env.FLAREBASE_DOCKER_DEPLOYMENT_ID === undefined,
    markers: items.map(({ marker }) => marker),
    durable: durable.map(({ marker }) => marker),
    other: other.map(({ marker }) => marker),
  });
}

export async function POST({ admin }) {
  await admin.table('checks').insert({ id: 'shared', marker: 'saved in Docker' });
  await admin.table('do_checks').insert({ id: 'shared', marker: 'durable in Docker' });
  await admin.table('other_do_checks').insert({ id: 'shared', marker: 'other object in Docker' });
  return Response.json({ ok: true });
}
`,
    'utf-8',
  );
  writeFileSync(
    join(projectDir, 'web', 'dist', 'index.html'),
    '<!doctype html><html><body>docker smoke frontend</body></html>\n',
    'utf-8',
  );
  cpSync(dockerfileSource, join(projectDir, 'Dockerfile'));

  const tag = process.env.FLAREBASE_DOCKER_SMOKE_TAG?.trim()
    || `flarebase-docker-smoke:${Date.now()}`;
  const dockerNetwork = process.env.FLAREBASE_DOCKER_SMOKE_NETWORK?.trim() || null;
  const containerName = `flarebase-docker-smoke-${Date.now()}`;
  const volume = `${containerName}-data`;
  const legacyVolume = `${containerName}-legacy`;
  const mount = (name, readOnly = false) =>
    `type=volume,source=${name},target=/data,volume-nocopy${readOnly ? ',readonly' : ''}`;
  const deploymentId = randomBytes(16).toString('hex');
  const otherDeploymentId = randomBytes(16).toString('hex');
  const serviceKey = randomBytes(32).toString('hex');
  const admin = { email: 'docker-smoke@example.test', password: `Smoke!A${randomBytes(16).toString('hex')}` };
  const envFile = join(projectDir, '.env.release');
  const wrongEnvFile = join(tempRoot, 'wrong.env');
  const envContent = [
    `SERVICE_KEY=${serviceKey}`,
    `JWT_USER_SECRET=${randomBytes(32).toString('hex')}`,
    `JWT_ADMIN_SECRET=${randomBytes(32).toString('hex')}`,
  ].join('\n');
  writeFileSync(envFile, `${envContent}\nFLAREBASE_DOCKER_DEPLOYMENT_ID=${deploymentId}\n`, { mode: 0o600 });
  writeFileSync(wrongEnvFile, `${envContent}\nFLAREBASE_DOCKER_DEPLOYMENT_ID=${otherDeploymentId}\n`, { mode: 0o600 });
  const port = dockerNetwork ? 8787 : allocatePort();

  if (!keepImage) {
    cleanupTasks.push(() => {
      try {
        execFileSync('docker', ['image', 'rm', '-f', tag], { stdio: 'ignore', timeout: 20_000 });
      } catch {
        // ignore
      }
    });
  }
  cleanupTasks.push(() => {
    for (const name of [volume, legacyVolume]) {
      spawnSync('docker', ['volume', 'rm', name], { stdio: 'ignore', timeout: 20_000 });
    }
  });
  cleanupTasks.push(() => {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore', timeout: 20_000 });
  });

  log('Building Docker image through the CLI...');
  const buildRaw = run(
    process.execPath,
    [cliEntry, '--json', 'docker', 'build', '--tag', tag],
    {
      cwd: projectDir,
      env: {
        ...process.env,
        NO_COLOR: '1',
      },
      timeout: DOCKER_BUILD_TIMEOUT_MS,
    },
  );
  const buildResult = JSON.parse(buildRaw.trim());
  ensure(buildResult.status === 'success', 'Docker build did not report success.');

  const contextDir = buildResult.contextDir;
  if (contextDir) {
    const sizeKb = Number.parseInt(
      execFileSync('du', ['-sk', contextDir], { encoding: 'utf-8', timeout: 10_000 }).split(/\s+/)[0] ?? '0',
      10,
    );
    ensure(Number.isFinite(sizeKb) && sizeKb > 0, 'Could not determine Docker build context size.');
    ensure(sizeKb < 100 * 1024, `Docker build context is unexpectedly large: ${(sizeKb / 1024).toFixed(1)} MB`);
    log(`Docker build context size: ${(sizeKb / 1024).toFixed(1)} MB`);
  }

  function startContainer() {
    return run('docker', [
      'run', '-d', '--name', containerName,
      ...(dockerNetwork ? ['--network', dockerNetwork] : ['-p', `127.0.0.1:${port}:8787`]),
      '--env-file', envFile,
      '--env', `FLAREBASE_DOCKER_SMOKE=${smokeEnvValue}`,
      '--mount', mount(volume),
      tag,
    ], { timeout: 60_000 }).trim();
  }

  function readVolume(name, command) {
    return run('docker', [
      'run', '--rm', '--network', 'none', '--read-only', '--mount', mount(name, true),
      '--entrypoint', '/bin/sh', tag, '-ec', command,
    ]).trim();
  }

  function expectRefusedStartup(name, id, expected) {
    runExpectFailure('docker', [
      'run', '--rm', '--network', 'none', '--mount', mount(name),
      '--env', `FLAREBASE_DOCKER_DEPLOYMENT_ID=${id}`, tag,
    ], expected);
  }

  runExpectFailure('docker', [
    'run', '--rm', '--network', 'none', '--tmpfs', '/data',
    '--env', `FLAREBASE_DOCKER_DEPLOYMENT_ID=${deploymentId}`, tag,
  ], /Mount a persistent Docker volume at \/data/);
  run('docker', [
    'run', '--rm', '--network', 'none', '--mount', mount(legacyVolume), '--entrypoint', '/bin/sh',
    tag, '-ec', 'mkdir /data/v3; printf %s legacy-d1 > /data/v3/legacy.sqlite; chmod 700 /data',
  ]);
  const inspectLegacy = 'ls -An /data; stat -c "%u:%g:%a" /data /data/v3/legacy.sqlite; sha256sum /data/v3/legacy.sqlite';
  const legacyBefore = readVolume(legacyVolume, inspectLegacy);
  expectRefusedStartup(legacyVolume, deploymentId, /contains data but has no ownership marker/);
  ensure(readVolume(legacyVolume, inspectLegacy) === legacyBefore, 'The rejected unmarked volume was modified.');

  log('Starting Docker container on an empty named volume...');
  const containerId = startContainer();
  ensure(containerId.length > 0, 'Docker run did not return a container id.');
  run('docker', [
    'exec',
    containerName,
    'sh',
    '-lc',
    'test -s /etc/ssl/certs/ca-certificates.crt',
  ], { capture: true, timeout: 20_000 });
  const versions = run('docker', ['exec', containerName, 'node', '-e', [
    'const { realpathSync } = require("node:fs");',
    'const { createRequire } = require("node:module");',
    'const read = createRequire(realpathSync("/usr/local/bin/wrangler"));',
    'console.log(read("../package.json").version, read("miniflare/package.json").version);',
  ].join(' ')], { timeout: 20_000 }).trim();
  ensure(versions === '3.114.17 3.20250718.3', `Unexpected Docker runtime versions: ${versions}`);

  const probeHost = dockerNetwork ? containerName : '127.0.0.1';
  const baseUrl = `http://${probeHost}:${port}`;
  const healthUrl = `${baseUrl}/api/health`;
  const frontendUrl = `${baseUrl}/`;

  let frontendResponse;
  try {
    await waitForHttp(healthUrl, async (response) => response.ok);
    frontendResponse = await waitForHttp(frontendUrl, async (response) => {
      if (!response.ok) return false;
      const body = await response.text();
      return body.includes('docker smoke frontend');
    });
  } catch (error) {
    const logs = readDockerLogs(containerName);
    const inspect = readDockerInspect(containerName);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Docker smoke failed before the container served traffic.\n${message}${inspect ? `\n\nContainer state:\n${inspect}` : ''}${logs ? `\n\nContainer logs:\n${logs}` : ''}`,
    );
  }

  ensure(frontendResponse.ok, 'Frontend route did not return a successful response.');
  function readIdentity() {
    return readVolume(volume, 'cat /data/.flarebase-docker-volume.json');
  }
  const identity = readIdentity();
  const marker = JSON.parse(identity);
  ensure(marker.version === 1 && marker.format === 'lean-core-single-d1' && marker.deploymentId === deploymentId,
    'Docker did not claim the empty volume with the expected format and deployment ID.');
  const serviceHeaders = { 'X-FlareBase-Service-Key': serviceKey };
  const postJson = (path, body, headers = {}) => smokeFetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const createdAdmin = await postJson('/admin/api/data/admins', admin, serviceHeaders);
  ensure(createdAdmin.status === 200, `Could not bootstrap the smoke admin: HTTP ${createdAdmin.status}.`);
  async function verifyLogin() {
    const login = await postJson('/admin/api/auth/login', admin);
    ensure(login.ok && typeof (await login.json()).accessToken === 'string', 'Could not log in as the smoke admin.');
  }
  await verifyLogin();

  const forgedAnonymous = await smokeFetch(`${baseUrl}/api/auth/signin/anonymous`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-connecting-ip': '127.0.0.1',
    },
    body: '{}',
  });
  ensure(
    forgedAnonymous.status === 403,
    `Self-hosted runtime trusted a forged CF loopback header (status ${forgedAnonymous.status}).`,
  );

  const functionUrl = `${baseUrl}/api/functions/hello`;
  const initial = await smokeFetch(functionUrl);
  ensure(initial.ok && (await initial.json()).envMatches, 'Worker did not receive the exact container environment value.');
  const saved = await smokeFetch(functionUrl, { method: 'POST' });
  ensure(saved.ok, `Could not write the Docker smoke record: HTTP ${saved.status}.`);

  const upload = new FormData();
  upload.append('key', 'recreate.txt');
  upload.append('file', new Blob(['persisted object'], { type: 'text/plain' }), 'recreate.txt');
  const uploaded = await smokeFetch(`${baseUrl}/api/storage/smokefiles/upload`, {
    method: 'POST', headers: serviceHeaders, body: upload, signal: AbortSignal.timeout(20_000),
  });
  ensure(uploaded.status === 201, `Could not write the Docker smoke object: HTTP ${uploaded.status}.`);

  const cliArgs = [
    '--', cliEntry, '--json', 'docker', 'run', '--tag', tag, '--detach', '--replace', '--name', containerName,
    '--port', `127.0.0.1:${port}`, '--bootstrap-admin-email', admin.email,
  ];
  runExpectFailure(process.execPath, [...cliArgs, '--volume', legacyVolume, '--env-file', envFile],
    /does not use the requested named volume/, projectDir);
  runExpectFailure(process.execPath, [...cliArgs, '--volume', volume, '--env-file', wrongEnvFile],
    /docker_volume_preflight_failed/, projectDir);
  ensure(run('docker', ['container', 'inspect', '--format', '{{.Id}} {{.State.Running}}', containerName]).trim()
    === `${containerId} true`, 'CLI removed or stopped the running container after a rejected replacement.');

  const roomUrl = `${baseUrl}/api/v1/smoke-room`;
  const scheduled = await smokeFetch(roomUrl, { method: 'POST' });
  ensure(scheduled.ok, 'The business Worker could not schedule a room alarm.');
  const { deadline } = await scheduled.json();
  ensure(Number.isFinite(deadline), 'The business Worker did not persist the room deadline.');

  log('Stopping and removing the container, then recreating it on the same volume...');
  run('docker', ['stop', '--time', '2', containerName], { timeout: 60_000 });
  run('docker', ['container', 'rm', containerName], { timeout: 60_000 });
  expectRefusedStartup(volume, otherDeploymentId, /belongs to a different deployment/);
  ensure(readIdentity() === identity, 'A foreign deployment changed the existing volume marker.');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(0, deadline - Date.now() + 100)));
  const recreatedId = startContainer();
  ensure(recreatedId && recreatedId !== containerId, 'The test did not create a new Docker container.');
  const restored = await waitForHttp(functionUrl, (response) => response.ok);
  const { envMatches, volumeIdentityIsPrivate, markers, durable, other } = await restored.json();
  ensure(envMatches && volumeIdentityIsPrivate && markers.includes('saved in Docker'),
    'Docker recreation did not preserve the D1 record and environment, or exposed the launcher identity.');
  ensure(JSON.stringify(durable) === '["durable in Docker"]'
    && JSON.stringify(other) === '["other object in Docker"]',
  'Docker recreation did not preserve both isolated DO tables.');
  ensure(readIdentity() === identity, 'Recreation rewrote the volume marker.');
  await verifyLogin();
  const restoredFile = await smokeFetch(`${baseUrl}/api/storage/smokefiles/recreate.txt`, { headers: serviceHeaders });
  ensure(restoredFile.ok && (await restoredFile.text()) === 'persisted object', 'Docker recreation lost the uploaded object.');
  const recovered = await smokeFetch(roomUrl);
  ensure(recovered.ok && (await recovered.json()).timedOut === 1, 'The business Worker did not recover the expired room alarm at startup.');
  ensure(!readDockerLogs(containerName).includes('FlareBase Docker runtime smoke'), 'Container environment values were printed in logs.');
  if (!dockerNetwork) {
    log('Checking the CLI replacement path on the verified volume...');
    const cliResult = JSON.parse(run(process.execPath, [...cliArgs, '--volume', volume, '--env-file', envFile], {
      cwd: projectDir,
      timeout: 150_000,
    }));
    const replacedId = run('docker', ['container', 'inspect', '--format', '{{.Id}}', containerName]).trim();
    ensure(cliResult.status === 'success' && cliResult.bootstrapAdmin === 'already-configured'
      && replacedId && replacedId !== recreatedId && readIdentity() === identity,
    'CLI did not replace the container while keeping its verified data and existing admin account.');
    await verifyLogin();
    log('CLI --replace reused the verified volume and existing administrator.');
  }
  log(`Docker smoke passed: named volume ownership, admin login, D1 and two isolated DO rows, R2 file and DO alarm after recreation on Wrangler/Miniflare ${versions}`);
  if (keepImage) {
    log(`Retained verified image for follow-up scanning: ${tag}`);
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const skipIfUnavailable = process.argv.includes('--skip-if-unavailable')
    || process.env.FLAREBASE_SKIP_DOCKER_SMOKE_IF_UNAVAILABLE === '1';
  if (skipIfUnavailable && /Cannot connect to the Docker daemon|Docker daemon is not responding/i.test(message)) {
    process.stdout.write('Skipping docker smoke test because the Docker daemon is not responding.\n');
    process.exitCode = 0;
  } else {
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
} finally {
  cleanup();
}
