import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { verifyWorkerdRelease } from './smoke-workerd-release.mjs';

const [packageArg, ...options] = process.argv.slice(2);
if (!packageArg || options.some((option) => option !== '--workerd' && option !== '--audit')) {
  throw new Error('Usage: node scripts/smoke-git-release.mjs <tarball-or-git-spec> [--workerd] [--audit]');
}
const isGitSpec = packageArg.startsWith('git+') || packageArg.startsWith('github:');
const packageSpec = isGitSpec || packageArg.startsWith('file:')
  ? packageArg
  : `file:${resolve(packageArg)}`;
const packageName = isGitSpec ? 'flarebase' : '@eslizn/flarebase';

const project = mkdtempSync(join(tmpdir(), 'flarebase-consumer-'));
const sourceRoot = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
assert(!realpathSync(project).startsWith(sourceRoot + sep), 'The consumer must not live in the source workspace.');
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
  if (isGitSpec) {
    writeFileSync(join(project, '.npmrc'), 'allow-git=root\n');
  }
  const consumerManifestPath = join(project, 'package.json');
  const consumerManifest = {
    name: 'flarebase-consumer',
    private: true,
    type: 'module',
    dependencies: { [packageName]: packageSpec },
  };
  const install = (command) => execFileSync('npm', [command, '--ignore-scripts', '--no-audit', '--no-fund'], opts);
  const readLock = () => JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8')).packages;
  writeFileSync(consumerManifestPath, JSON.stringify(consumerManifest));

  install('install');
  const lockKey = `node_modules/${packageName}`;
  const installedEntry = readLock()[lockKey];
  assert(installedEntry, `Missing lockfile entry: ${lockKey}`);
  const lockedRef = isGitSpec ? installedEntry.resolved : installedEntry.integrity;
  if (isGitSpec) {
    assert.match(lockedRef, /#[a-f0-9]{40}$/);
  } else {
    assert.match(lockedRef, /^sha512-/);
  }
  install('ci');
  assert.equal(isGitSpec ? readLock()[lockKey].resolved : readLock()[lockKey].integrity, lockedRef);
  for (const peer of ['wrangler', 'react', 'react-dom', 'react-native', '@react-native-async-storage/async-storage']) {
    assert(!Object.keys(readLock()).some((path) => path.endsWith('/node_modules/' + peer) || path === 'node_modules/' + peer),
      `${peer} was installed without an explicit consumer dependency.`);
  }
  const packageRoot = realpathSync(join(project, 'node_modules', ...packageName.split('/')));
  assert(packageRoot.startsWith(realpathSync(project) + sep), 'FlareBase resolved outside the isolated installation.');
  const release = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(release.engines.node, '>=26.0.0');
  assert.equal(release.peerDependenciesMeta.wrangler.optional, true);
  const internalScope = join(packageRoot, 'payload', 'node_modules', '@flarebase');
  assert(!readdirSync(internalScope).some((name) =>
    name === 'ports' || name === 'platform-cloudflare' || name.startsWith('adapter-')));
  assert(!existsSync(join(internalScope, 'sdk')), 'The compatibility entry must not ship an aggregate package.');
  assert(!Object.hasOwn(release.dependencies, '@codemirror/lang-html'), 'Dashboard-only dependencies must not be installed.');
  assert(!Object.hasOwn(release.exports, './platforms/cloudflare'));
  const toolingRoot = join(internalScope, 'cli', 'dist');
  for (const retired of ['commands/docker.js', 'commands/pack.js', 'templates/self-host']) {
    assert(!existsSync(join(toolingRoot, retired)), `Retired runtime file shipped: ${retired}`);
  }
  console.log('Package install retains the Worker and CLI without the retired platform workspaces or optional peers.');

  if (options.includes('--audit')) {
    execFileSync('npm', ['audit', '--omit=dev', '--audit-level=high'], opts);
  }

  writeFileSync(consumerManifestPath, JSON.stringify({
    ...consumerManifest,
    devDependencies: { wrangler: release.peerDependencies.wrangler, react: '19.2.0', 'react-dom': '19.2.0' },
  }));
  install('install');
  install('ci');
  assert.equal(isGitSpec ? readLock()[lockKey].resolved : readLock()[lockKey].integrity, lockedRef);
  assert(!existsSync(join(project, 'node_modules/.bin/flarebase')));
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { defineConfig, defineFunction } from ${JSON.stringify(packageName)};
    import { createClient } from ${JSON.stringify(`${packageName}/web`)};
    import { createAdminClient } from ${JSON.stringify(`${packageName}/admin`)};
    import * as sdk from ${JSON.stringify(`${packageName}/sdk`)};
    import { createServerClient } from ${JSON.stringify(`${packageName}/ssr`)};
    import { AuthForm } from ${JSON.stringify(`${packageName}/auth-ui-react`)};
    import { run } from ${JSON.stringify(`${packageName}/tooling`)};
    for (const entry of [defineConfig, defineFunction, createClient, createAdminClient, createServerClient, AuthForm]) {
      assert.equal(typeof entry, 'function');
    }
    for (const entry of ['core', 'ssr', 'sdk', 'plugin', 'auth-ui-react/styles.css', 'react-native']) {
      assert(import.meta.resolve(${JSON.stringify(`${packageName}/`)} + entry));
    }
    assert.equal(sdk.createClient, createClient);
    assert.equal(sdk.createAdminClient, createAdminClient);
    const cjs = createRequire(import.meta.url)(${JSON.stringify(`${packageName}/sdk`)});
    for (const name of ['createClient', 'createAdminClient', 'increment']) {
      assert.equal(typeof cjs[name], 'function');
    }
    process.exitCode = await run(['init', '--no-dev']);
  `], opts);
  for (const retired of ['Dockerfile', '.dockerignore']) assert(!existsSync(join(project, retired)));
  const scripts = JSON.parse(readFileSync(consumerManifestPath, 'utf8')).scripts;
  assert(!Object.hasOwn(scripts, 'docker:build'));
  assert(!Object.hasOwn(scripts, 'docker:run'));
  for (const retired of ['docker', 'pack', 'build-app']) {
    assert.throws(() => execFileSync(process.execPath, [
      join(project, 'scripts', 'flarebase.mjs'), retired,
    ], { ...opts, stdio: 'pipe' }), (error) => error.status !== 0 && /unknown command/i.test(error.stderr?.toString()));
  }
  const fixtureSecret = randomBytes(32).toString('hex');
  const runtimeEnv = join(project, '.env.smoke');
  writeFileSync(runtimeEnv, `SERVICE_KEY=${fixtureSecret}\n`, { mode: 0o600 });
  function setRevision(marker) {
    writeFileSync(join(project, 'functions', 'persistence-version.ts'), `
      import { defineFunction } from ${JSON.stringify(packageName)};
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
    import { defineActor, defineConfig } from ${JSON.stringify(packageName)};
    export default defineConfig({
      release: true,
      actors: {
        probe: defineActor({
          async onCall(ctx, method, marker) {
            if (method === 'write') await ctx.storage.put('marker', marker);
            return await ctx.storage.get('marker');
          },
        }),
      },
      auth: { emailAuth: true },
      serviceKeys: { keys: [{ kid: 'root', tier: 'root', scopes: ['*'],
        secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
      kv: { probe: { binding: 'PROBE_KV' } },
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
        durable_probe: {
          storage: 'do',
          schema: { marker: { type: 'string', required: true } },
          access: { insert: (auth) => !!auth, read: (auth) => !!auth },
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
  writeFileSync(join(project, 'functions', 'persistence-kv.ts'), `
    import { defineFunction } from ${JSON.stringify(packageName)};
    export default defineFunction({
      trigger: { type: 'http', method: 'POST' },
      handler: async (context) => {
        const kv = context.admin.kv('probe');
        const { marker } = await context.request.json();
        if (typeof marker === 'string') await kv.set('persistence', marker);
        return { marker: await kv.get('persistence') };
      },
    });
  `);
  writeFileSync(join(project, 'functions', 'persistence-actor.ts'), `
    import { defineFunction } from ${JSON.stringify(packageName)};
    export default defineFunction({
      trigger: { type: 'http', method: 'POST' },
      handler: async (ctx) => {
        const { marker } = await ctx.request.json();
        const actor = ctx.admin.actor('probe').id('persistence');
        return { marker: await actor.call(typeof marker === 'string' ? 'write' : 'read', marker) };
      },
    });
  `);
  // Named application KV bindings are explicit inputs to Wrangler local dev.
  const wranglerConfig = join(project, 'wrangler.toml');
  writeFileSync(wranglerConfig, readFileSync(wranglerConfig, 'utf8') + `
[[kv_namespaces]]
binding = "PROBE_KV"
id = "8eab60483d504099a487e84d6e671426"
`);
  const dryRun = JSON.parse(execFileSync(process.execPath, [
    join(project, 'scripts', 'flarebase.mjs'), '--json', 'deploy', '--dry-run',
  ], { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 90_000 }));
  assert.equal(dryRun.status, 'dry-run');
  assert.equal(dryRun.functions, 4);
  assert(existsSync(join(dryRun.bundleDir, 'wrangler.toml')));
  assert(existsSync(join(dryRun.bundleDir, '.flarebase/runtime/server/src/_functions-registry.ts')));
  assert(!existsSync(join(dryRun.bundleDir, 'flarebase-app.json')));
  assert(!existsSync(join(project, 'flarebase-schema.lock.json')), 'Dry run wrote a schema lock.');
  const cloudflareUpload = join(project, 'cloudflare-worker.multipart');
  execFileSync(process.execPath, [
    join(project, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
    'deploy', '--dry-run', '--no-autoconfig', '--config', join(dryRun.bundleDir, 'wrangler.toml'),
    '--outfile', cloudflareUpload,
  ], { ...opts, timeout: 90_000 });
  assert(statSync(cloudflareUpload).size > 0, 'Wrangler did not produce an upload payload.');
  console.log('FlareBase dry-run and Wrangler upload build passed without publishing or writing a schema lock.');

  const entry = join(project, 'sdk-smoke.ts');
  writeFileSync(entry, `
    import { defineConfig, defineFunction } from ${JSON.stringify(packageName)};
    import type { HttpClient } from ${JSON.stringify(`${packageName}/core`)};
    import { createClient } from ${JSON.stringify(`${packageName}/web`)};
    import { createAdminClient } from ${JSON.stringify(`${packageName}/admin`)};
    import { createServerClient } from ${JSON.stringify(`${packageName}/ssr`)};
    import { definePlugin } from ${JSON.stringify(`${packageName}/plugin`)};
    import { run } from ${JSON.stringify(`${packageName}/tooling`)};
    import { createClient as createCompatClient } from ${JSON.stringify(`${packageName}/sdk`)};
    export type CoreRef = HttpClient;
    export const entries = [
      defineConfig,
      defineFunction,
      createClient,
      createAdminClient,
      createServerClient,
      definePlugin,
      run,
      createCompatClient,
    ];
  `);
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  execFileSync(process.execPath, [tsc, '--noEmit', '--strict', '--module', 'ESNext',
    '--moduleResolution', 'bundler', '--target', 'ES2022', entry], opts);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { buildSync } from 'esbuild';
    for (const [contents, extra] of [
      [${JSON.stringify(`import { createClient } from '${packageName}/web'; console.log(createClient);`)}, {}],
      [${JSON.stringify(`import { AuthForm } from '${packageName}/auth-ui-react'; console.log(AuthForm);`)}, {}],
      [${JSON.stringify(`import { createClient } from '${packageName}/react-native'; console.log(createClient);`)}, {
        conditions: ['react-native'], external: ['react-native'],
      }],
    ]) {
      const { metafile } = buildSync({
        stdin: { contents, resolveDir: process.cwd() },
        platform: 'browser', bundle: true, write: false, metafile: true,
        ...extra,
      });
      assert(Object.keys(metafile.inputs).every((path) =>
        !/@flarebase\\/(cli|server)\\//.test(path) && !path.includes('/wrangler/')));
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
  assert(
    release.version === healthBody.version || release.version.startsWith(`${healthBody.version}-`),
    `Installed package (${release.version}) and Worker (${healthBody.version}) versions must match`,
  );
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
  async function bootstrap() {
    const setup = await fetch(`${base}/admin/api/setup/status`, { signal: AbortSignal.timeout(5000) });
    assert(setup.ok);
    const setupState = await setup.json();
    assert.equal(setupState.needsSetup, true);
    assert.equal(setupState.setupMethod, 'browser', 'An empty admin table is created from the dashboard');
    const created = await fetch(`${base}/admin/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(created.status, 201, 'Browser admin setup');
  }
  await bootstrap();

  const probeEnv = {
    ...env,
    FLAREBASE_ACCEPTANCE_ORIGIN: base,
    FLAREBASE_ACCEPTANCE_ADMIN_EMAIL: adminEmail,
    FLAREBASE_ACCEPTANCE_ADMIN_PASSWORD: adminPassword,
    FLAREBASE_ACCEPTANCE_USER_EMAIL: 'persistence-user@example.test',
    FLAREBASE_ACCEPTANCE_USER_PASSWORD: userPassword,
  };
  const probe = (phase, marker, runtime = 'miniflare') => execFileSync(process.execPath, [
    join(sourceRoot, 'scripts', 'smoke-miniflare-persistence.mjs'), phase,
  ], {
    ...opts,
    env: {
      ...probeEnv, FLAREBASE_ACCEPTANCE_MARKER: marker, FLAREBASE_ACCEPTANCE_RUNTIME: runtime,
      FLAREBASE_ACCEPTANCE_STATE: join(project, `persistence-${runtime}.json`),
    },
    timeout: 120_000,
  });
  probe('before', beforeMarker);
  await stopDev();
  setRevision(afterMarker);
  await startDev(afterMarker);
  probe('after', afterMarker);
  console.log('Git candidate install, npm ci, dry-run, SDK, dashboard and local release-mode persistence passed.');
  if (options.includes('--workerd')) {
    await stopDev();
    await verifyWorkerdRelease({
      project, env, base, setRevision, bootstrap, probe, serviceKey: fixtureSecret,
    });
  }
} catch (error) {
  if (log) process.stderr.write(log);
  throw error;
} finally {
  await stopDev();
  rmSync(project, { recursive: true, force: true });
}
