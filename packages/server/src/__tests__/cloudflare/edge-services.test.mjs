import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

import { cloudflareCaptcha } from '../../lib/cloudflare/captcha.js';

const { Response } = globalThis;

afterEach(() => vi.restoreAllMocks());

test('Turnstile sends credentials only to the fixed endpoint and parses the provider identity', async () => {
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    success: true, hostname: 'fixture.test', action: 'signin', secret: 'not exposed',
  }));
  const result = await cloudflareCaptcha({ secret: 'fixture-key', timeoutMs: 500 }).verify({
    token: 'fixture-token', clientIp: '192.0.2.1',
  });
  assert.deepEqual(result, { status: 'verified', hostname: 'fixture.test', action: 'signin' });
  const [endpoint, request] = transport.mock.calls[0];
  assert.equal(endpoint, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(request.redirect, 'manual');
  assert.deepEqual(JSON.parse(request.body), {
    secret: 'fixture-key', response: 'fixture-token', remoteip: '192.0.2.1',
  });
});

test('Turnstile does not mistake a verdict, malformed body or redirect for a transient transport outage', async () => {
  const replies = [
    Response.json({ success: false, 'error-codes': ['timeout-or-network-error'] }),
    Response.json({ success: false, 'error-codes': ['internal-error'] }),
    new Response(null, { status: 302, headers: { location: 'https://unrelated.test' } }),
    new Response('x'.repeat(65537)),
    new Response(null, { status: 429 }),
  ];
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => replies.shift());
  const port = cloudflareCaptcha({ secret: 'fixture-key', timeoutMs: 800 });
  const verify = () => port.verify({ token: 'fixture-token' });
  assert.deepEqual(await verify(), { status: 'rejected', reasons: ['timeout-or-network-error'] });
  for (let i = 0; i < 3; i++) assert.deepEqual(await verify(), { status: 'unavailable', transient: false });
  assert.deepEqual(await verify(), { status: 'unavailable', transient: true });
  assert.equal(transport.mock.calls.length, 5);
});
