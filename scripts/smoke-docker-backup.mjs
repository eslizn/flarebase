import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return String(port);
}

export async function smokeDockerBackup(project, env) {
  const scope = `flarebase-backup-${randomBytes(6).toString('hex')}`;
  const serviceKey = randomBytes(32).toString('hex');
  const projects = [];
  const testEnv = {
    ...env,
    FLAREBASE_IMAGE: `${scope}:test`,
    FLAREBASE_BIND_ADDRESS: '127.0.0.1',
    FLAREBASE_SERVICE_KEY: serviceKey,
    CLOUDFLARE_ACCOUNT_ID: '',
    CLOUDFLARE_API_TOKEN: '',
  };
  const run = (bin, args, extraEnv) => execFileSync(bin, args, {
    cwd: project,
    env: { ...testEnv, ...extraEnv },
    stdio: 'inherit',
  });
  const cli = (args, url) => run('npm', ['run', 'flarebase', '--', ...args], { FLAREBASE_URL: url });

  cpSync(new URL('../examples/docker-compose/compose.yaml', import.meta.url), join(project, 'compose.yaml'));
  writeFileSync(join(project, '.env.release'), [
    `JWT_USER_SECRET=${randomBytes(32).toString('hex')}`,
    `JWT_ADMIN_SECRET=${randomBytes(32).toString('hex')}`,
    `SERVICE_KEY=${serviceKey}`,
    '',
  ].join('\n'), { mode: 0o600 });
  writeFileSync(join(project, 'flarebase.config.ts'), `
    import { defineConfig } from 'flarebase';
    const table = { schema: { marker: { type: 'string', required: true } } } as const;
    export default defineConfig({
      release: true,
      databases: {
        app: { tables: { appChecks: table } },
        legacy: { provider: 'do', tables: { legacyChecks: table } },
        tenants: { instance: true, tables: { tenantChecks: table } },
      },
      storage: { buckets: { fixtures: { access: { read: () => false } } } },
      serviceKeys: {
        keys: [{ kid: 'root', tier: 'root', scopes: ['*'], secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }],
      },
    });
  `);
  const boot = async (suffix) => {
    const name = `${scope}-${suffix}`;
    const port = await freePort();
    projects.push({ name, port });
    run('docker', ['compose', '-p', name, 'up', '-d', '--wait', '--wait-timeout', '90'], { FLAREBASE_PORT: port });
    return `http://127.0.0.1:${port}`;
  };

  try {
    run('npm', ['run', 'docker:build', '--', '--tag', testEnv.FLAREBASE_IMAGE]);
    const source = await boot('source');
    cli(['backup', 'create', '--output', 'empty-backup'], source);
    const cases = [
      ['app', null, 'appChecks', 'd1'],
      ['legacy', null, 'legacyChecks', 'static-do'],
      ['tenants', 'fixture-tenant', 'tenantChecks', 'dynamic-do'],
    ];
    const script = (code, url, extraEnv = {}) => run(process.execPath, ['--input-type=module', '-e', code], {
      FLAREBASE_URL: url, ...extraEnv,
    });
    const setup = `
      import assert from 'node:assert/strict';
      import { createAdminClient } from 'flarebase/admin';
      const admin = createAdminClient(process.env.FLAREBASE_URL, { serviceKey: process.env.FLAREBASE_SERVICE_KEY });
      const cases = ${JSON.stringify(cases)};
      const bucket = admin.storage.bucket('fixtures');
    `;
    script(setup + `
      for (const [namespace, id, table, marker] of cases) {
        await admin.db(namespace, id ?? undefined).table(table).insert({ marker });
      }
      await bucket.upload('fixture.txt', new Blob(['backup-bytes'], { type: 'text/plain' }));
    `, source);
    cli(['backup', 'create', '--include-storage', '--output', 'populated-backup'], source);
    const archive = readdirSync(join(project, 'populated-backup')).filter((name) => name.endsWith('.tar.gz'));
    assert.equal(archive.length, 1);

    const target = await boot('target');
    cli(['backup', 'restore', '--from', join('populated-backup', archive[0]), '--dry-run', '--skip-secrets'], target);
    cli(['backup', 'restore', '--from', join('populated-backup', archive[0]), '--yes', '--skip-secrets'], target);
    script(setup + `
      for (const [namespace, id, table, marker] of cases) {
        const { items } = await admin.db(namespace, id ?? undefined).table(table).getList();
        assert.deepEqual(items.map((row) => row.marker), [marker], namespace);
      }
      assert.equal(await (await bucket.download('fixture.txt')).text(), 'backup-bytes');
    `, target);
    console.log('Docker backup of fresh and populated volumes, including D1, static and dynamic DOs, and R2 restore passed.');
  } catch (error) {
    await delay(1000);
    for (const { name, port } of projects) {
      try {
        run('docker', ['compose', '-p', name, 'logs', '--tail', '100'], { FLAREBASE_PORT: port });
      } catch (logError) {
        console.error(logError.message);
      }
    }
    throw error;
  } finally {
    let cleanupFailed = false;
    for (const { name, port } of projects.reverse()) {
      try {
        run('docker', ['compose', '-p', name, 'down', '--volumes'], { FLAREBASE_PORT: port });
      } catch (error) {
        console.error(error.message);
        cleanupFailed = true;
      }
    }
    try {
      execFileSync('docker', ['image', 'inspect', testEnv.FLAREBASE_IMAGE], { stdio: 'ignore' });
      run('docker', ['image', 'rm', testEnv.FLAREBASE_IMAGE]);
    } catch (error) {
      if (projects.length) {
        console.error(error.message);
        cleanupFailed = true;
      }
    }
    if (cleanupFailed) process.exitCode = 1;
  }
}
