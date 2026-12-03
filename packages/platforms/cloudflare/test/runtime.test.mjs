import assert from 'node:assert/strict';
import test from 'node:test';
import { cloudflareRuntime, SELF_HOST_GATEWAY_AUTHORITY_HEADER } from '../dist/index.js';

test('runtime trusts only the address authority for its selected ingress', () => {
  const edge = '192.0.2.5';
  const forwarded = '198.51.100.10';
  const proof = 'a'.repeat(64);
  const request = new Request('http://upstream.example.test/route', {
    headers: {
      'cf-connecting-ip': edge,
      'x-forwarded-for': `${forwarded}, 198.51.100.11`,
      'x-forwarded-host': 'public.example.test:443',
      'x-forwarded-proto': 'https',
    },
  });

  assert.equal(cloudflareRuntime().clientIp(request), undefined);
  assert.equal(cloudflareRuntime({ mode: 'unrecognized' }).clientIp(request), undefined);
  for (const mode of ['cloudflare', 'local-development']) {
    const runtime = cloudflareRuntime({ mode, gatewaySecret: proof, operatorProxyOptIn: () => true });
    assert.equal(runtime.clientIp(request), edge);
    assert.equal(runtime.publicOrigin(request), 'http://upstream.example.test');
    assert.equal(runtime.isSecure(request), false);
  }

  const hosted = cloudflareRuntime({ mode: 'self-hosted', gatewaySecret: proof, operatorProxyOptIn: () => true });
  assert.equal(hosted.clientIp(request), undefined);
  assert.equal(hosted.publicOrigin(request), 'http://upstream.example.test');
  assert.equal(hosted.isSecure(request), false);
  request.headers.set(SELF_HOST_GATEWAY_AUTHORITY_HEADER, 'b'.repeat(64));
  assert.equal(hosted.clientIp(request), undefined);
  request.headers.set(SELF_HOST_GATEWAY_AUTHORITY_HEADER, proof);
  assert.equal(hosted.clientIp(request), forwarded);
  assert.equal(hosted.publicOrigin(request), 'https://public.example.test');
  assert.equal(hosted.isSecure(request), true);
});

test('region prefers provider metadata and does not consume a client trace header on self-host or dev', () => {
  const request = new Request('https://fixture.example.test/', { headers: { 'cf-ray': 'fixture-LHR' } });
  const edge = cloudflareRuntime({ mode: 'cloudflare' });
  const dev = cloudflareRuntime({ mode: 'local-development' });
  const selfHost = cloudflareRuntime({ mode: 'self-hosted' });
  assert.equal(edge.region(request), 'LHR');
  assert.equal(dev.region(request), undefined);
  assert.equal(selfHost.region(request), undefined);
  request.headers.set('cf-ray', 'fixture-INVALID');
  assert.equal(edge.region(request), undefined);
  Object.defineProperty(request, 'cf', { value: { colo: 'NRT' } });
  assert.equal(edge.region(request), 'NRT');
  assert.equal(dev.region(request), 'NRT');
  assert.equal(selfHost.region(request), undefined);
});

test('supplies epoch time, distinct random UUIDs, and retains the native background receiver', async () => {
  const tasks = [];
  const execution = {
    waitUntil(task) {
      assert.equal(this, execution);
      tasks.push(task);
    },
  };
  const runtime = cloudflareRuntime({}, execution);
  const start = Date.now();
  assert(runtime.now() >= start && runtime.now() <= Date.now());
  const id = runtime.uuid();
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(runtime.uuid(), id);
  assert.equal(cloudflareRuntime().background, undefined);
  const task = Promise.resolve('fixture');
  runtime.background.waitUntil(task);
  assert.deepEqual(tasks, [task]);
  assert.deepEqual(await Promise.all(tasks), ['fixture']);
});
