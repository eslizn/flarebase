import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  cloudflareDeploy,
  readPublishedWorkerMigrationTag,
  readPublishedWorkerMigrationTagOptional,
} from '../src/lib/cloudflare/deploy.js';

const { process, URL, Response } = globalThis;

const accountId = 'a'.repeat(32);
const dbId = 'b'.repeat(32);
const kvId = 'c'.repeat(32);
const never = () => assert.fail('Unexpected network request');

test('verifies the migration tag of the exact published Worker and fails closed on missing tags', async () => {
  const read = (items) => readPublishedWorkerMigrationTag(accountId, 'worker-a', 'test-token', async (url, init) => {
    assert.equal(new URL(url).pathname, `/client/v4/accounts/${accountId}/workers/scripts`);
    assert.equal(init.redirect, 'error');
    return Response.json({ success: true, result: items });
  });
  const readOptional = (items) => readPublishedWorkerMigrationTagOptional(accountId, 'worker-a', 'test-token', async () => {
    return Response.json({ success: true, result: items });
  });
  assert.equal(await read([{ id: 'worker-b', migration_tag: 'other' }, { id: 'worker-a', migration_tag: 'previous' }]), 'previous');
  await assert.rejects(() => read([{ id: 'worker-b', migration_tag: 'other' }]), /Could not verify/);
  await assert.rejects(() => read([{ id: 'worker-a' }]), /Could not verify/);
  assert.equal(await readOptional([{ id: 'worker-a', migration_tag: 'previous' }]), 'previous');
  assert.equal(await readOptional([{ id: 'worker-a' }]), null);
  await assert.rejects(() => readOptional([{ id: 'worker-b', migration_tag: 'other' }]), /Could not verify/);
});

test('scopes synchronous provisioning to the selected account and staged Wrangler config', () => {
  const calls = [];
  const { database, kv } = cloudflareDeploy({
    accountId,
    resourceConfig: { cwd: '/fixture', configPath: '/fixture/preview.toml' },
    request: never,
    runResource(args, options) {
      calls.push([args, options]);
      return [
        JSON.stringify([{ name: 'project-primary', uuid: dbId }]),
        `database_id = "${dbId}"`,
        JSON.stringify([{ id: kvId, title: 'project-kv' }]),
        `id = "${kvId}"`,
      ][calls.length - 1];
    },
  });
  assert.deepEqual(database.list(), [{ id: dbId, name: 'project-primary' }]);
  assert.deepEqual(database.create('project-primary'), { id: dbId, name: 'project-primary' });
  assert.deepEqual(kv.list(), [{ id: kvId, name: 'project-kv' }]);
  assert.deepEqual(kv.create('project-kv'), { id: kvId, name: 'project-kv' });
  assert.deepEqual(calls.map(([args]) => args.slice(0, -2)), [
    ['wrangler', 'd1', 'list', '--json'],
    ['wrangler', 'd1', 'create', 'project-primary', '--no-update-config'],
    ['wrangler', 'kv', 'namespace', 'list'],
    ['wrangler', 'kv', 'namespace', 'create', 'project-kv', '--no-update-config'],
  ]);
  for (const [args, options] of calls) {
    assert.deepEqual(args.slice(-2), ['--config', '/fixture/preview.toml']);
    assert.deepEqual(options, { cwd: '/fixture', accountId, stdio: ['ignore', 'pipe', 'pipe'] });
  }
});

test('streams and captures a local publishing subprocess without disclosing secrets to the port', async () => {
  const stdout = [];
  const stderr = [];
  const adapter = cloudflareDeploy({
    accountId,
    request: never,
    wrangler(args) {
      assert.deepEqual(args, ['wrangler', 'deploy', '--config', 'effective.toml', '--secrets-file', 'atomic.json']);
      return {
        command: process.execPath,
        args: ['-e', 'console.log(process.env.CLOUDFLARE_ACCOUNT_ID);console.error("fixture stderr");process.exitCode=17'],
      };
    },
  });
  const run = await adapter.publish({ cwd: process.cwd(), configPath: 'effective.toml', secretsPath: 'atomic.json' }, {
    stdout: text => stdout.push(text),
    stderr: text => stderr.push(text),
  });
  assert.equal(run.code, 17);
  assert.equal(stdout.join(''), accountId + '\n');
  assert.equal(stderr.join(''), 'fixture stderr\n');
  assert.match(run.output, new RegExp(accountId));
  assert.match(run.output, /fixture stderr/);
});

test('refuses management calls when authentication is absent', async () => {
  const { kv, database, captcha } = cloudflareDeploy({ accountId, request: never });
  await assert.rejects(kv.deleteVerified(kvId), /API token/);
  await assert.rejects(database.verifyOwned({ id: dbId, name: 'example' }), /API token/);
  await assert.rejects(captcha.verify({}), /API token/);
});
