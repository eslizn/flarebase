import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const template = fileURLToPath(new URL('../examples/workerd-self-host/', import.meta.url));

export async function verifyWorkerdRelease({ project, env, base, setRevision, bootstrap, probe, serviceKey }) {
  const container = `flarebase-workerd-smoke-${randomBytes(8).toString('hex')}`;
  const volume = `${container}-data`;
  const directory = join(project, 'deploy', 'workerd');
  mkdirSync(directory, { recursive: true });
  for (const file of ['Dockerfile', 'prepare.mjs', 'workerd.json']) {
    copyFileSync(join(template, file), join(directory, file));
  }
  const configPath = join(directory, 'workerd.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.kv_namespaces.push({ binding: 'PROBE_KV', id: 'persistence-probe' });
  writeFileSync(configPath, JSON.stringify(config));

  const envFile = join(project, '.env.workerd-smoke');
  const userSecret = randomBytes(32).toString('hex');
  const adminSecret = randomBytes(32).toString('hex');
  writeFileSync(envFile, [
    `JWT_USER_SECRET=${userSecret}`, `JWT_ADMIN_SECRET=${adminSecret}`, `SERVICE_KEY=${serviceKey}`,
  ].join('\n') + '\n', { mode: 0o600 });

  const docker = (args, options = {}) => execFileSync('docker', args, {
    cwd: project, env, stdio: 'inherit', timeout: 180_000, ...options,
  });
  const runPrepare = (...args) => execFileSync(process.execPath, [join(directory, 'prepare.mjs'), ...args], {
    cwd: project, env, stdio: 'inherit', timeout: 120_000,
  });
  const images = [];
  let running = false;
  const stop = () => {
    if (!running) return;
    docker(['stop', '--time', '5', container]);
    docker(['rm', container]);
    running = false;
  };
  async function start(marker) {
    const context = join(project, `workerd-${marker}`);
    const runtimeConfig = join(project, `runtime-${marker}.json`);
    const image = `${container}:${marker}`;
    setRevision(marker);
    runPrepare('build', context);
    const buildConfig = readFileSync(join(context, 'wrangler.json'), 'utf8');
    assert(!JSON.parse(buildConfig).vars, 'Runtime bindings must not be included in the image context.');
    for (const secret of [userSecret, adminSecret, serviceKey]) {
      assert(!buildConfig.includes(secret), 'A synthetic runtime secret reached the Docker build context.');
    }

    runPrepare('runtime-config', context, envFile, runtimeConfig);
    // Test-only secrets: the mkdtemp project is private on the host, while
    // the bind mount gives workerd's non-root UID access to this one file.
    chmodSync(runtimeConfig, 0o444);
    docker(['build', '--file', join(directory, 'Dockerfile'), '--tag', image, context]);
    images.push(image);
    docker(['run', '--detach', '--name', container, '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--publish', `127.0.0.1:${new URL(base).port}:8787`,
      '--mount', `type=volume,source=${volume},target=/data`,
      '--mount', `type=bind,source=${runtimeConfig},target=/app/wrangler.json,readonly`, image]);
    running = true;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const current = await fetch(`${base}/api/functions/persistence-version`, {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(1500),
      }).then(response => response.ok ? response.json() : null).catch(() => null);
      if (current?.marker === marker) return;
      await delay(300);
    }
    throw new Error(`Standalone workerd did not serve revision ${marker}.`);
  }

  docker(['volume', 'create', volume]);
  try {
    await start('workerd-before');
    await bootstrap();
    probe('before', 'workerd-before', 'workerd');
    stop();
    await start('workerd-after');
    probe('after', 'workerd-after', 'workerd');
    const dashboard = await fetch(`${base}/admin`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    assert.equal(dashboard.status, 200);
    assert.match(await dashboard.text(), /<title>FlareBase Admin<\/title>/);
    console.log('Official workerd image upgrade, dashboard and same-volume persistence passed.');
  } catch (error) {
    if (running) docker(['logs', container]);
    throw error;
  } finally {
    try {
      stop();
    } finally {
      docker(['volume', 'rm', volume]);
      if (images.length) docker(['image', 'rm', ...images]);
    }
  }
}
