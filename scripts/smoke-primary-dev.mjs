#!/usr/bin/env node

// Run after: pnpm --filter @flarebase/cli... run build
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { LOAD_DB_BUDGET, measurePrimaryLoad } from './measure-primary-load.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'packages', 'cli', 'dist', 'index.js');
const temp = join(root, '.tmp');
mkdirSync(temp, { recursive: true });
const project = mkdtempSync(join(temp, 'flat-schema-dev-smoke.'));
const runtimeEnv = join(project, '.env.smoke');
writeFileSync(runtimeEnv, '# Explicit runtime variables for the probe\n', { mode: 0o600 });
const childEnv = { ...process.env, NO_COLOR: '1', WRANGLER_SEND_METRICS: 'false' };
delete childEnv.CLOUDFLARE_API_TOKEN;
delete childEnv.CLOUDFLARE_ACCOUNT_ID;

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

function runCli(...args) {
  const child = spawn(process.execPath, ['--', entry, ...args], { cwd: project, env: childEnv });
  let output = '';
  let detectedSidecarPort = null;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => {
      output = (output + chunk).slice(-24_000);
      if (detectedSidecarPort === null) {
        const clean = output.replace(ANSI_CSI_RE, '');
        const match = clean.match(/Schema Editor sidecar on :(\d+)/);
        if (match) detectedSidecarPort = Number(match[1]);
      }
    });
  }
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, done, output: () => output, sidecarPort: () => detectedSidecarPort };
}

async function stopCli(run) {
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGTERM');
  const controller = new AbortController();
  try {
    const stopped = await Promise.race([
      run.done,
      delay(15_000, null, { signal: controller.signal }),
    ]);
    if (!stopped) {
      run.child.kill('SIGKILL');
      await run.done;
      throw new Error('The dev CLI did not shut down on SIGTERM.');
    }
  } finally {
    controller.abort();
  }
}

function freePort() {
  const listener = createServer();
  return new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      listener.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const admin = { email: 'admin@example.test', password: randomBytes(20).toString('hex') + 'Aa!' };
const user = { email: 'user@example.test', password: randomBytes(20).toString('hex') + 'Aa!' };
let rowPath = '/api/db/tables/notes';
const includeLoad = process.argv.includes('--load');

function request(path, body, token) {
  return fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
}

async function json(status, path, body, token) {
  const response = await request(path, body, token);
  assert.equal(response.status, status, path);
  return response.json();
}

function dev(name) {
  return runCli('dev', '--env-file', runtimeEnv, '--port', String(port), '--host', '127.0.0.1', '--isolated', name);
}

async function ready(run) {
  for (let i = 0; i < 240; i++) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error(`Dev exited before health was ready: ${run.output()}`);
    }
    try {
      if ((await request('/api/health')).ok) return;
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
    }
    await delay(250);
  }
  throw new Error(`The Worker did not become ready: ${run.output()}`);
}

function digestTree(path) {
  const hash = createHash('sha256');
  for (const name of readdirSync(path).sort()) {
    hash.update(name).update('\0');
    const child = join(path, name);
    if (statSync(child).isDirectory()) hash.update(digestTree(child));
    else hash.update(readFileSync(child));
  }
  return hash.digest('hex');
}

let running;
let passed = false;
try {
  const init = runCli('init', '--no-dev');
  assert.equal((await init.done).code, 0, init.output());
  writeFileSync(join(project, 'flarebase.config.ts'), `import { defineConfig } from '@flarebase/shared';
export default defineConfig({
  auth: { emailAuth: true },
  ${includeLoad ? `rateLimiting: { db: { requests: ${LOAD_DB_BUDGET}, window: '5m' } },` : ''}
  database: {
    tables: {
      demo_seed: { schema: { label: { type: 'string', required: true } } },
      ${includeLoad ? `load_notes: {
        schema: { owner: { type: 'string' }, value: { type: 'string', required: true } },
        access: {
          read: (auth, row) => auth?.id === row.owner,
          insert: (auth) => !!auth,
          update: (auth, row) => auth?.id === row.owner,
          delete: (auth, row) => auth?.id === row.owner,
        },
      },` : ''}
      notes: {
        schema: { owner: { type: 'string' }, text: { type: 'string' } },
        fts: ['text'],
        access: { insert: (auth) => !!auth, read: (auth, row) => auth?.id === row.owner },
      },
    },
  },
});
`);

  running = dev('restart-probe');
  await ready(running);
  const runtime = join(project, '.flarebase', 'targets', 'dev-app-primary');
  const generated = readdirSync(runtime).filter((name) => name.startsWith('.wrangler.generated.'));
  assert.equal(generated.length, 1);
  const wrangler = readFileSync(join(runtime, generated[0]), 'utf8');
  assert.equal([...wrangler.matchAll(/^\[\[d1_databases\]\]$/gm)].length, 1);
  assert.doesNotMatch(wrangler, /DatabaseDO|DB_D1_|name = "DATABASE"/);
  assert.match(wrangler, /\[\[d1_databases\]\]\s*binding = "DB"/);

  const seedFile = join(project, 'flarebase.seed.json');
  const seedPath = '/api/db/tables/demo_seed';
  writeFileSync(seedFile, JSON.stringify({ demo_seed: [{ id: 'initial-seed', label: 'initial fixture' }] }));
  const seed = runCli('--json', 'seed', '--url', origin);
  assert.equal((await seed.done).code, 0, seed.output());
  assert.equal((await json(200, seedPath + '/initial-seed')).label, 'initial fixture');
  writeFileSync(seedFile, JSON.stringify({ demo_seed: [{ id: 'reseeded', label: 'replacement fixture' }] }));
  const reseed = runCli('--json', 'seed', '--url', origin, '--reset');
  assert.equal((await reseed.done).code, 0, reseed.output());
  assert.equal((await request(seedPath + '/initial-seed')).status, 404);
  assert.equal((await json(200, seedPath + '/reseeded')).label, 'replacement fixture');

  assert.equal((await json(200, '/admin/api/setup/status')).needsSetup, true);
  await json(201, '/admin/api/setup', admin);
  const { accessToken: adminToken } = await json(200, '/admin/api/auth/login', admin);
  assert.equal((await request('/admin/api/data/dev-info', undefined, adminToken)).status, 404, '/admin/api/data/dev-info');
  const sidecarPort = running.sidecarPort();
  assert.ok(Number.isInteger(sidecarPort) && sidecarPort > 0, `Missing sidecar port in dev output:\n${running.output()}`);
  async function sidecar(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${sidecarPort}${path}`, {
      method,
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, data: await response.json() };
  }
  const probe = await sidecar('POST', '/schema/tables?dbKey=legacy', { name: 'not_created', schema: {} });
  assert.equal(probe.status, 400);
  const createdTable = await sidecar('POST', '/schema/tables', { name: 'journal', schema: { headline: { type: 'text' } } });
  assert.equal(createdTable.status, 201, JSON.stringify(createdTable.data));
  const schema = await sidecar('GET', '/schema');
  assert.ok(schema.data.schema.journal);
  assert.equal(schema.data.schema.journal.namespace, undefined);
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await request('/admin/api/data/schema', undefined, adminToken);
      if (response.ok && (await response.json()).schema.journal) break;
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
    }
    if (attempt === 119) throw new Error('The created table did not propagate into the Worker.');
    await delay(250);
  }

  await json(201, '/api/auth/signup', user);
  const first = await json(200, '/api/auth/signin', user);
  const body = { owner: first.user.id, text: 'survives restart' };
  const row = await json(201, rowPath, body, first.accessToken);
  assert.ok(row.id);
  const renamed = await sidecar('PUT', '/schema/tables/notes/rename', { newName: 'notebook' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  rowPath = '/api/db/tables/notebook';
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await request(`${rowPath}/${row.id}`, undefined, first.accessToken);
      if (response.ok) {
        assert.equal((await response.json()).text, body.text);
        break;
      }
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
    }
    if (attempt === 119) throw new Error('The renamed table did not retain its data after config reload.');
    await delay(250);
  }
  await stopCli(running);

  running = dev('restart-probe');
  await ready(running);
  assert.equal((await json(200, '/admin/api/setup/status')).needsSetup, false);
  assert.equal(typeof (await json(200, '/admin/api/auth/login', admin)).accessToken, 'string');
  const second = await json(200, '/api/auth/signin', user);
  assert.equal(second.user.id, first.user.id);
  const restored = await json(200, `${rowPath}/${row.id}`, undefined, second.accessToken);
  assert.deepEqual({ id: restored.id, owner: restored.owner, text: restored.text }, { id: row.id, ...body });
  const found = await json(200, rowPath + '/search?search=survives', undefined, second.accessToken);
  assert.equal(found.items[0]?.id, row.id);
  assert.equal((await request('/api/db/tables/notes', undefined, second.accessToken)).status, 404);
  if (includeLoad) await measurePrimaryLoad({ request, json, user, session: second });

  const resetArgs = ['--json', 'dev', '--isolated', 'restart-probe', '--reset-local-db'];
  const occupied = runCli(...resetArgs, '--port', String(await freePort()));
  assert.equal((await occupied.done).code, 1, occupied.output());
  assert.match(occupied.output(), /Local DB state is locked/);
  assert.equal((await json(200, seedPath + '/reseeded')).label, 'replacement fixture');
  await stopCli(running);

  const state = join(project, '.flarebase', 'dev', 'restart-probe', 'state', 'v3');
  const d1 = join(state, 'd1');
  const originalD1 = digestTree(d1);
  const unrelated = join(state, 'kv', 'reset-sentinel');
  mkdirSync(dirname(unrelated), { recursive: true });
  writeFileSync(unrelated, 'keep KV');
  const reset = runCli(...resetArgs, '--port', String(port));
  assert.equal((await reset.done).code, 0, reset.output());
  const { recoveryPath } = JSON.parse(reset.output());
  assert.equal(typeof recoveryPath, 'string');
  assert.equal(existsSync(d1), false);
  assert.equal(digestTree(recoveryPath), originalD1);
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep KV');

  running = dev('restart-probe');
  await ready(running);
  assert.equal((await json(200, '/admin/api/setup/status')).needsSetup, true);
  assert.equal((await request(seedPath + '/reseeded')).status, 404);
  await stopCli(running);
  renameSync(d1, join(project, 'new-test-db-after-reset'));
  renameSync(recoveryPath, d1);
  assert.equal(digestTree(d1), originalD1);

  running = dev('restart-probe');
  await ready(running);
  assert.equal((await json(200, '/admin/api/setup/status')).needsSetup, false);
  assert.equal((await json(200, seedPath + '/reseeded')).label, 'replacement fixture');
  await stopCli(running);

  const legacy = join(project, '.flarebase', 'dev', 'unmarked', 'state');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'old-state'), 'existing local data');
  running = dev('unmarked');
  const controller = new AbortController();
  try {
    const rejected = await Promise.race([running.done, delay(30_000, null, { signal: controller.signal })]);
    assert.ok(rejected?.code, 'Expected the process to reject unmarked state');
  } finally {
    controller.abort();
  }
  assert.match(running.output(), /Cannot reuse unmarked dev state for single D1/);
  assert.deepEqual(readdirSync(legacy), ['old-state']);
  assert.equal(readFileSync(join(legacy, 'old-state'), 'utf8'), 'existing local data');
  passed = true;
  console.log('PASS: Primary-D1 seed, schema editor and restart; live-slot reset refusal; reset and recovery of the real D1 store with KV unchanged.');
} finally {
  if (running) await stopCli(running);
  if (passed && !process.argv.includes('--keep')) {
    rmSync(project, { recursive: true, force: true });
  } else {
    console.log(`Fixture retained at ${project}`);
  }
}
