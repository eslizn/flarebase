import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCloudflareRegion, getTrustedClientIp } from '../../lib/cloudflare/runtime.js';

const { Request } = globalThis;

test('only the hosted and Wrangler-local ingresses use the authoritative address header', () => {
  const request = new Request('https://fixture.test', {
    headers: { 'cf-connecting-ip': '192.0.2.5', 'x-forwarded-for': '198.51.100.10' },
  });
  for (const mode of ['cloudflare', 'local-development']) {
    assert.equal(getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: mode }, request), '192.0.2.5');
  }
  assert.equal(getTrustedClientIp({}, request), undefined);
  assert.equal(getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: 'unknown' }, request), undefined);
});

test('region prefers Workers metadata and does not consume a local trace header', () => {
  const request = new Request('https://fixture.test', { headers: { 'cf-ray': '123-LAX' } });
  const hosted = { FLAREBASE_RUNTIME_MODE: 'cloudflare' };
  const local = { FLAREBASE_RUNTIME_MODE: 'local-development' };
  assert.equal(getCloudflareRegion(hosted, request), 'LAX');
  assert.equal(getCloudflareRegion(local, request), undefined);
  Object.defineProperty(request, 'cf', { value: { colo: 'HKG' } });
  assert.equal(getCloudflareRegion(hosted, request), 'HKG');
  assert.equal(getCloudflareRegion(local, request), 'HKG');
  assert.equal(getCloudflareRegion({}, request), undefined);
});
