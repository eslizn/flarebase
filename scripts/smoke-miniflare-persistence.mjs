#!/usr/bin/env node
// Verify persistence between two versions of an isolated Worker.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const validMarker = /^[a-z0-9][a-z0-9-]{0,63}$/;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const table = '/api/db/tables/persistence_probe';
const durableTable = '/api/db/tables/durable_probe';
const kvFunction = '/api/functions/persistence-kv';
const actorFunction = '/api/functions/persistence-actor';
const storage = '/api/storage/persistence-probe';
const ensure = (condition, description) => {
  if (!condition) throw new Error(description);
};

function required(name) {
  const value = process.env[name];
  ensure(value, `Set ${name} in the execution environment.`);
  return value;
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`Could not read ${label} as JSON.`);
  }
}

function loopbackOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid acceptance origin.'); }
  ensure(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/',
    'Use a bare origin with no credentials, query, fragment or path.');
  ensure(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port,
    'Persistence acceptance requires an explicit loopback HTTP port.');
  return url.origin;
}

async function run() {
  const [phase, ...flags] = process.argv.slice(2);
  ensure((phase === 'before' || phase === 'after') && flags.length === 0,
    'Usage: node smoke-miniflare-persistence.mjs before|after');
  const origin = loopbackOrigin(required('FLAREBASE_ACCEPTANCE_ORIGIN'));
  const runtime = process.env.FLAREBASE_ACCEPTANCE_RUNTIME === 'workerd' ? 'workerd' : 'Miniflare';
  const stateFile = required('FLAREBASE_ACCEPTANCE_STATE');
  const marker = required('FLAREBASE_ACCEPTANCE_MARKER');
  ensure(validMarker.test(marker), 'Invalid Worker revision marker.');
  const previous = phase === 'after' ? readJson(stateFile, 'the before-phase evidence') : null;
  if (phase === 'after') {
    ensure(previous?.version === 1 && previous.origin === origin, 'Before-phase evidence does not match this target.');
    ensure(typeof previous.marker === 'string' && validMarker.test(previous.marker) && previous.marker !== marker,
      'Use a different Worker revision marker.');
    ensure(/^[a-f0-9]{32}$/.test(previous.nonce) && /^[a-f0-9]{64}$/.test(previous.fileSha256)
      && typeof previous.rowId === 'string' && previous.rowId.length > 0 && previous.rowId.length <= 128
      && typeof previous.durableRowId === 'string' && previous.durableRowId.length > 0 && previous.durableRowId.length <= 128
      && typeof previous.userId === 'string' && previous.userId.length > 0
      && typeof previous.adminId === 'string' && previous.adminId.length > 0,
    'Invalid before-phase evidence.');
  }

  async function request(path, status, { token, data, form } = {}) {
    const headers = new Headers();
    if (token) headers.set('authorization', `Bearer ${token}`);
    if (data) headers.set('content-type', 'application/json');
    let response;
    try {
      response = await fetch(origin + path, {
        method: data || form ? 'POST' : 'GET', headers,
        body: form ?? (data ? JSON.stringify(data) : undefined),
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`HTTP request failed at ${path} (network, timeout or redirect).`);
    }
    ensure(response.status === status, `${path}: expected HTTP ${status}, received ${response.status}.`);
    return response;
  }
  async function json(...args) {
    const response = await request(...args);
    try { return await response.json(); } catch { throw new Error(`Invalid JSON from ${args[0]}.`); }
  }
  const served = await json('/api/functions/persistence-version', 200);
  ensure(served?.marker === marker, 'The Worker is not serving the expected revision marker.');
  ensure((await json('/admin/api/setup/status', 200)).needsSetup === false,
    'Bootstrap the test administrator through the CLI before running the probe.');
  const admin = { email: required('FLAREBASE_ACCEPTANCE_ADMIN_EMAIL'), password: required('FLAREBASE_ACCEPTANCE_ADMIN_PASSWORD') };
  const user = { email: required('FLAREBASE_ACCEPTANCE_USER_EMAIL'), password: required('FLAREBASE_ACCEPTANCE_USER_PASSWORD') };
  ensure(admin.email.toLowerCase() !== user.email.toLowerCase(), 'Use separate fixture administrator and user emails.');

  const adminLogin = await json('/admin/api/auth/login', 200, { data: admin });
  ensure(typeof adminLogin?.accessToken === 'string' && typeof adminLogin.admin?.id === 'string',
    'Administrator login returned no authenticated identity.');
  const catalog = await json('/admin/api/data/schema', 200, { token: adminLogin.accessToken });
  ensure(catalog?.schema?.persistence_probe, 'Authenticated administrator cannot read the probe table schema.');
  if (phase === 'before') {
    // Claim the state path before creating fixture data; never overwrite earlier evidence.
    writeFileSync(stateFile, '', { flag: 'wx', mode: 0o600 });
    await request('/api/auth/signup', 201, { data: user });
  }
  const login = await json('/api/auth/signin', 200, { data: user });
  const token = login?.accessToken;
  const userId = login?.user?.id;
  ensure(typeof token === 'string' && typeof userId === 'string', 'Business-user login returned no authenticated identity.');

  let evidence = previous;
  if (phase === 'before') {
    const nonce = randomBytes(16).toString('hex');
    const row = await json(table, 201, { token, data: { marker: nonce } });
    ensure(typeof row?.id === 'string' && row.id.length > 0, 'Table write returned no record ID.');
    const durable = await json(durableTable, 201, { token, data: { marker: nonce } });
    ensure(typeof durable?.id === 'string' && durable.id.length > 0, 'Durable Object table write returned no record ID.');
    ensure((await json(kvFunction, 200, { token, data: { marker: nonce } })).marker === nonce,
      'KV write did not match.');
    ensure((await json(actorFunction, 200, { token, data: { marker: nonce } })).marker === nonce,
      'Actor write did not match.');
    const form = new FormData();
    const file = randomBytes(512);
    form.append('key', `${nonce}.bin`);
    form.append('file', new Blob([file]), 'persistence.bin');
    await request(`${storage}/upload`, 201, { token, form });
    evidence = { version: 1, origin, marker, nonce, rowId: row.id, durableRowId: durable.id, userId,
      adminId: adminLogin.admin.id, fileSha256: hash(file) };
  }
  ensure(evidence.adminId === adminLogin.admin.id && evidence.userId === userId,
    'Administrator or business-user identity changed.');
  const row = await json(`${table}/${encodeURIComponent(evidence.rowId)}`, 200, { token });
  ensure(row?.id === evidence.rowId && row?.marker === evidence.nonce && row?.ownerId === userId,
    'Persisted D1 record did not match.');
  const durable = await json(`${durableTable}/${encodeURIComponent(evidence.durableRowId)}`, 200, { token });
  ensure(durable?.id === evidence.durableRowId && durable?.marker === evidence.nonce,
    'Persisted Durable Object record did not match.');
  ensure((await json(kvFunction, 200, { token, data: {} })).marker === evidence.nonce, 'Persisted KV value did not match.');
  ensure((await json(actorFunction, 200, { token, data: {} })).marker === evidence.nonce, 'Persisted actor state did not match.');
  const response = await request(`${storage}/${evidence.nonce}.bin`, 200, { token });
  ensure(hash(Buffer.from(await response.arrayBuffer())) === evidence.fileSha256, 'Persisted R2 bytes did not match.');
  if (phase === 'before') writeFileSync(stateFile, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`${runtime} ${phase}: administrator and user logged in; D1, DO table, actor, KV and R2 data matched.`);
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
