import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const gitDependency = process.argv[2];
if (!gitDependency?.startsWith('git+') || !gitDependency.includes('#')) {
  throw new Error('Usage: node scripts/smoke-git-release.mjs <Git dependency with a version ref>');
}

const project = mkdtempSync(join(tmpdir(), 'flarebase-consumer-'));
const sourceRoot = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
assert(!realpathSync(project).startsWith(sourceRoot + sep), 'The Git consumer must not live in the source workspace.');
const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_ACCOUNT_ID',
  'FLAREBASE_SERVICE_KEY', 'SERVICE_KEY', 'FLAREBASE_URL']) delete env[key];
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
  const consumerManifestPath = join(project, 'package.json');
  const consumerManifest = {
    name: 'flarebase-consumer',
    private: true,
    type: 'module',
    dependencies: { flarebase: gitDependency },
  };
  const install = (command) => execFileSync('npm', [command, '--ignore-scripts', '--no-audit', '--no-fund'], opts);
  const readLock = () => JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8')).packages;
  writeFileSync(consumerManifestPath, JSON.stringify(consumerManifest));

  install('install');
  const gitLock = readLock()['node_modules/flarebase'].resolved;
  assert.match(gitLock, /#[a-f0-9]{40}$/);
  install('ci');
  assert.equal(readLock()['node_modules/flarebase'].resolved, gitLock);
  for (const peer of ['wrangler', 'react', 'react-dom', 'react-native', '@react-native-async-storage/async-storage']) {
    assert(!Object.keys(readLock()).some((path) => path.endsWith('/node_modules/' + peer) || path === 'node_modules/' + peer),
      `${peer} was installed without an explicit consumer dependency.`);
  }
  const packageRoot = realpathSync(join(project, 'node_modules', 'flarebase'));
  assert(packageRoot.startsWith(realpathSync(project) + sep), 'FlareBase resolved outside the isolated installation.');
  const release = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(release.peerDependenciesMeta.wrangler.optional, true);
  const workspaceNames = ['@flarebase/ports', '@flarebase/adapter-email', '@flarebase/adapter-push', '@flarebase/adapter-realtime', '@flarebase/adapter-sql',
    '@flarebase/adapter-scheduler', '@flarebase/adapter-storage', '@flarebase/platform-cloudflare'];
  for (const name of workspaceNames) {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'payload', 'node_modules', name, 'package.json'), 'utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, release.version);
    assert.equal(typeof manifest.exports['.'].import, 'string');
    assert(!Object.keys(readLock()).some((path) => path.endsWith('/node_modules/' + name) || path === 'node_modules/' + name),
      `${name} was resolved as an npm dependency instead of bundled with the Git package.`);
  }
  console.log('External Git install and lockfile reinstall retain all internal platform modules without installing optional peers.');

  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { defineConfig } from 'flarebase';
    import { createClient } from 'flarebase/web';
    import {
      cloudflare, cloudflareActor, cloudflareActorState, cloudflareKv, cloudflareNamedKv, cloudflareRealtime, cloudflareStorage,
      cloudflareAssets, cloudflareRateLimit, cloudflareCaptcha, cloudflareVector, cloudflareEmail, cloudflarePush, cloudflareRuntime,
      cloudflareScheduler, cloudflareOAuthState, cloudflareAuth,
    } from 'flarebase/platforms/cloudflare';
    for (const exported of [
      defineConfig, createClient, cloudflare, cloudflareActor, cloudflareActorState, cloudflareKv, cloudflareNamedKv, cloudflareRealtime, cloudflareStorage,
      cloudflareAssets, cloudflareRateLimit, cloudflareCaptcha, cloudflareVector, cloudflareEmail, cloudflarePush, cloudflareRuntime,
    ]) {
      assert.equal(typeof exported, 'function');
    }
    const kv = cloudflareKv({ get: async (key, type) => type === 'json' ? { key } : 'value:' + key });
    assert.equal(await kv.get('fixture'), 'value:fixture');
    assert.deepEqual(await kv.getJson('fixture'), { key: 'fixture' });
    const state = cloudflareActorState({
      async list({ prefix }) { return new Map([[prefix + 'fixture', 1]]); },
    });
    assert.deepEqual([...(await state.list({ prefix: 'oauth:' }))], [['oauth:fixture', 1]]);
    const { database } = cloudflare({ DB: {
      prepare: (sql) => {
        assert.match(sql, /SELECT "notes"\\.\\* FROM "notes"/);
        return { bind: (...args) => {
          assert.deepEqual(args, [1, 100]);
          return { all: async () => ({ results: [{ id: 'n1', flag: 1 }] }) };
        } };
      },
      batch: () => { throw new Error('Unexpected write'); },
    } }, { notes: { schema: { flag: { type: 'boolean' } } } });
    assert.deepEqual(database.capabilities, { search: true, relations: true });
    const scan = await database.query('notes');
    assert.deepEqual(await scan.read({ filters: [['flag', '==', true]] }), [{ id: 'n1', flag: 1 }]);
    assert.equal(database.prepare, undefined);
    assert.equal(typeof database.schema.ensureReady, 'function');
    assert.equal(typeof database.responseCursors.findByToken, 'function');
    await assert.rejects(database.query('_users'), /Unknown business table/);
    await assert.rejects(import('flarebase/platforms/cloudflare/query-engine'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    });
    assert.equal('cloudflareDeploy' in await import('flarebase/platforms/cloudflare'), false);
    await assert.rejects(import('flarebase/platforms/cloudflare/deploy'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    });
    await assert.rejects(import('flarebase/platforms/cloudflare/deploy-destroy'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    });
    const email = cloudflareEmail({ provider: 'cloudflare', from: 'sender@example.test' }, {
      EMAIL: { send: async ({ to }) => ({ messageId: to }) },
    });
    assert.deepEqual(await email.send({ to: 'recipient@example.test', subject: 'Fixture', html: '<p>Fixture</p>' }),
      { success: true, messageId: 'recipient@example.test' });
    assert.equal(cloudflarePush(undefined), null);
    const runtime = cloudflareRuntime();
    assert.equal(runtime.clientIp(new Request('https://fixture.test', {headers: {'CF-Connecting-IP': '192.0.2.1'}})), undefined);
    assert.deepEqual(cloudflareScheduler.registration(['0 * * * *', ' 0 * * * * ']), { crons: ['0 * * * *'] });
    const oauthState = cloudflareOAuthState({
      idFromName: (name) => name,
      get: (name) => ({
        fetch: async (request) => {
          assert.equal(name, 'flarebase-oauth-state-v1:fixture');
          assert.equal(request.method, 'DELETE');
          return Response.json({ value: null });
        },
      }),
    });
    assert.equal(await oauthState.consume('fixture'), null);
    const auth = cloudflareAuth({
      DB: { prepare: (sql) => {
        assert.match(sql, /SELECT .* FROM _users WHERE id =/);
        return { bind: (id) => ({ first: async () => ({ id }) }) };
      } },
      AUTH: { idFromName: (name) => name, get: () => ({ fetch: async () => Response.json({ value: null }) }) },
    });
    assert.deepEqual(await auth.records.getUserById('fixture'), { id: 'fixture' });
    assert.equal(auth.records.query, undefined);
    assert.equal(await auth.oauthState.consume('fixture'), null);
    await assert.rejects(import('flarebase/platforms/cloudflare/auth-storage'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    });
  `], opts);

  writeFileSync(consumerManifestPath, JSON.stringify({
    ...consumerManifest,
    devDependencies: { wrangler: release.peerDependencies.wrangler, react: '19.2.0', 'react-dom': '19.2.0' },
  }));
  install('install');
  install('ci');
  assert.equal(readLock()['node_modules/flarebase'].resolved, gitLock);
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
  const fixtureSecret = randomBytes(32).toString('hex');
  const runtimeEnv = join(project, '.env.smoke');
  writeFileSync(runtimeEnv, `SERVICE_KEY=${fixtureSecret}\n`, { mode: 0o600 });
  function setRevision(marker) {
    writeFileSync(join(project, 'functions', 'persistence-version.ts'), `
      import { defineFunction } from 'flarebase';
      export default defineFunction({
        trigger: { type: 'http', method: 'GET' },
        handler: async () => ({ marker: ${JSON.stringify(marker)} }),
      });
    `);
  }
  const beforeMarker = 'candidate-before';
  const afterMarker = 'candidate-after';
  setRevision(beforeMarker);
  writeFileSync(join(project, 'flarebase.config.ts'), `
    import { defineConfig } from 'flarebase';
    export default defineConfig({
      release: true,
      auth: { emailAuth: true },
      serviceKeys: { keys: [{ kid: 'root', tier: 'root', scopes: ['*'],
        secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
      database: { tables: {
        posts: {
          schema: { title: { type: 'string', required: true } },
          access: { read: true, insert: true },
        },
        persistence_probe: {
          schema: { ownerId: { type: 'string' }, marker: { type: 'string', required: true } },
          access: { insert: (auth) => !!auth, read: (auth, row) => auth?.id === row.ownerId },
          handlers: { hooks: { beforeInsert: (auth) => ({ ownerId: auth?.id }) } },
        },
      } },
      storage: { buckets: {
        uploads: { access: { read: true, write: true } },
        'persistence-probe': { access: {
          read: (auth, file) => auth?.id === file.uploadedBy, write: (auth) => !!auth,
        } },
      } },
    });
  `);
  const dryRun = JSON.parse(execFileSync(process.execPath, [
    join(project, 'scripts', 'flarebase.mjs'), '--json', 'deploy', '--dry-run',
  ], { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 90_000 }));
  assert.equal(dryRun.status, 'dry-run');
  assert.equal(dryRun.functions, 2);
  assert(existsSync(join(dryRun.bundleDir, 'flarebase-app.json')));
  assert(!existsSync(join(project, 'flarebase-schema.lock.json')), 'Dry run wrote a schema lock.');
  console.log('Installed CLI built a deployment dry-run bundle without writing a schema lock.');

  const entry = join(project, 'sdk-smoke.ts');
  writeFileSync(entry, `
    import { defineConfig, defineFunction } from 'flarebase';
    import { createClient } from 'flarebase/web';
    import { createAdminClient } from 'flarebase/admin';
    import { definePlugin } from 'flarebase/plugin';
    import { cloudflare } from 'flarebase/platforms/cloudflare';
    export const entries = [defineConfig, defineFunction, createClient, createAdminClient, definePlugin, cloudflare];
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
      assert(Object.keys(metafile.inputs).every((path) =>
        !/@flarebase\\/(cli|server|platform-cloudflare)\\//.test(path) && !path.includes('/wrangler/')));
    }
  `], opts);

  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));

  const base = `http://127.0.0.1:${port}`;
  async function startDev(marker) {
    child = spawn('npm', ['run', 'dev', '--', '--env-file', runtimeEnv, '--host', '127.0.0.1', '--port', String(port)], {
      cwd: project,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.once('error', (error) => { log += `${error.message}\n`; });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => { log = (log + chunk.toString()).slice(-9000); });
    }
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      const revision = await fetch(`${base}/api/functions/persistence-version`, {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(1500),
      }).then((response) => response.ok ? response.json() : null).catch(() => null);
      if (revision?.marker === marker) return;
      await delay(300);
    }
    throw new Error(`Worker did not serve revision: ${marker}.`);
  }

  await startDev(beforeMarker);
  const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
  assert(health.ok, 'Worker health failed');
  const healthBody = await health.json();
  assert.equal(healthBody.status, 'ok');
  assert.equal(healthBody.version, release.version, 'Installed Git package and Worker must report the same version');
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
  const tablesApi = `${base}/api/db/tables/posts`;
  const inserted = await fetch(tablesApi, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'from the Git candidate' }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(inserted.status, 201, 'Primary D1 insert');
  const record = await inserted.json();
  const fetched = await fetch(`${tablesApi}/${encodeURIComponent(record.id)}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(fetched.status, 200, 'Primary D1 read');
  assert.equal((await fetched.json()).title, 'from the Git candidate');
  const upload = new FormData();
  upload.append('key', 'candidate.txt');
  upload.append('file', new Blob(['from the Git candidate'], { type: 'text/plain' }), 'candidate.txt');
  const savedFile = await fetch(`${base}/api/storage/uploads/upload`, {
    method: 'POST', body: upload, signal: AbortSignal.timeout(5000),
  });
  assert.equal(savedFile.status, 201, 'Storage upload via the bundled R2 adapter');
  const downloaded = await fetch(`${base}/api/storage/uploads/candidate.txt`, { signal: AbortSignal.timeout(5000) });
  assert.equal(downloaded.status, 200, 'Storage download via the bundled R2 adapter');
  assert.equal(await downloaded.text(), 'from the Git candidate');
  const adminEmail = 'persistence-admin@example.test';
  const adminPassword = randomBytes(24).toString('hex') + 'Aa!';
  const userPassword = randomBytes(24).toString('hex') + 'Aa!';
  const setup = await fetch(`${base}/admin/api/setup/status`, { signal: AbortSignal.timeout(5000) });
  assert(setup.ok);
  const setupState = await setup.json();
  assert.equal(setupState.needsSetup, true);
  assert.equal(setupState.setupMethod, 'cli', 'Acceptance candidate must enforce release bootstrap');
  const bootstrapped = JSON.parse(execFileSync(process.execPath, [
    join(project, 'scripts', 'flarebase.mjs'), '--json', 'admin', 'bootstrap',
    '--url', base, '--email', adminEmail, '--password-stdin',
  ], {
    cwd: project, env: { ...env, FLAREBASE_SERVICE_KEY: fixtureSecret },
    input: adminPassword + '\n', encoding: 'utf8', timeout: 20_000,
    stdio: ['pipe', 'pipe', 'inherit'],
  }));
  assert.equal(bootstrapped.action, 'created');

  const probeEnv = {
    ...env,
    FLAREBASE_ACCEPTANCE_ORIGIN: base,
    FLAREBASE_ACCEPTANCE_STATE: join(project, 'persistence-proof.json'),
    FLAREBASE_ACCEPTANCE_ADMIN_EMAIL: adminEmail,
    FLAREBASE_ACCEPTANCE_ADMIN_PASSWORD: adminPassword,
    FLAREBASE_ACCEPTANCE_USER_EMAIL: 'persistence-user@example.test',
    FLAREBASE_ACCEPTANCE_USER_PASSWORD: userPassword,
  };
  const probe = (phase, marker) => execFileSync(process.execPath, [
    join(sourceRoot, 'scripts', 'smoke-miniflare-persistence.mjs'), phase,
  ], { ...opts, env: { ...probeEnv, FLAREBASE_ACCEPTANCE_MARKER: marker }, timeout: 120_000 });
  probe('before', beforeMarker);
  await stopDev();
  setRevision(afterMarker);
  await startDev(afterMarker);
  probe('after', afterMarker);
  console.log('Git candidate install, npm ci, dry-run, SDK, dashboard and local release-mode persistence passed.');
} catch (error) {
  if (log) process.stderr.write(log);
  throw error;
} finally {
  await stopDev();
  rmSync(project, { recursive: true, force: true });
}
