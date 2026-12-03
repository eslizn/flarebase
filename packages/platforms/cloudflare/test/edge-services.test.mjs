import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudflareAssets, cloudflareCaptcha, cloudflareRateLimit } from '../dist/index.js';

test('assets forwards a conditional HEAD request, its receiver and the original response', async () => {
  const request = new Request('https://fixture.test/chunk.js', {
    method: 'HEAD', headers: { 'If-None-Match': '"chunk-v1"' },
  });
  const response = new Response(null, { status: 304, headers: { etag: '"chunk-v1"' } });
  const binding = { async fetch(input) {
    assert.equal(this, binding);
    assert.equal(input, request);
    return response;
  } };
  assert.equal(await cloudflareAssets(binding).fetch(request), response);
  assert.equal(cloudflareAssets(), undefined);
});

test('rate limiting forwards the original identity, denies the ceiling and propagates provider failures', async () => {
  const keys = [];
  const binding = { async limit({ key }) {
    assert.equal(this, binding);
    keys.push(key);
    if (key === 'failure') throw new Error('binding offline');
    return { success: keys.length === 1 };
  } };
  const limiter = cloudflareRateLimit(binding);
  assert.equal(await limiter.consume('user:fixture'), true);
  assert.equal(await limiter.consume('user:fixture'), false);
  await assert.rejects(limiter.consume('failure'), /binding offline/);
  assert.deepEqual(keys, ['user:fixture', 'user:fixture', 'failure']);
  assert.equal(cloudflareRateLimit(), undefined);
});

test('Turnstile sends credentials only to the fixed endpoint and parses the provider identity', async context => {
  const transport = context.mock.method(globalThis, 'fetch', async () => Response.json({
    success: true, hostname: 'fixture.test', action: 'signin', secret: 'not exposed',
  }));
  const result = await cloudflareCaptcha({ secret: 'fixture-key', timeoutMs: 500 }).verify({
    token: 'fixture-token', clientIp: '192.0.2.1',
  });
  assert.deepEqual(result, { status: 'verified', hostname: 'fixture.test', action: 'signin' });
  const [endpoint, request] = transport.mock.calls[0].arguments;
  assert.equal(endpoint, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(request.redirect, 'manual');
  assert.deepEqual(JSON.parse(request.body), {
    secret: 'fixture-key', response: 'fixture-token', remoteip: '192.0.2.1',
  });
});

test('Turnstile does not mistake a verdict, malformed body or redirect for a transient transport outage', async context => {
  const replies = [
    Response.json({ success: false, 'error-codes': ['timeout-or-network-error'] }),
    Response.json({ success: false, 'error-codes': ['internal-error'] }),
    new Response(null, { status: 302, headers: { location: 'https://unrelated.test' } }),
    new Response('x'.repeat(65537)),
    new Response(null, { status: 429 }),
  ];
  const transport = context.mock.method(globalThis, 'fetch', async () => replies.shift());
  const port = cloudflareCaptcha({ secret: 'fixture-key', timeoutMs: 800 });
  const verify = () => port.verify({ token: 'fixture-token' });
  assert.deepEqual(await verify(), { status: 'rejected', reasons: ['timeout-or-network-error'] });
  for (let i = 0; i < 3; i++) assert.deepEqual(await verify(), { status: 'unavailable', transient: false });
  assert.deepEqual(await verify(), { status: 'unavailable', transient: true });
  assert.equal(transport.mock.callCount(), 5);
});
