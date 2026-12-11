import { afterEach, expect, it, vi } from 'vitest';
import { mayReturnAuthDebugSecret } from '../lib/auth-debug.js';
import { setConfig } from '../lib/runtime-config.js';
import type { Env } from '../types.js';

const local = { FLAREBASE_RUNTIME_MODE: 'local-development' } as Env;
const hosted = { FLAREBASE_RUNTIME_MODE: 'cloudflare' } as Env;
const request = (host: string, peer: string) => new Request(`http://${host}/`, {
  headers: { 'CF-Connecting-IP': peer },
});
const loopback = request('localhost', '127.0.0.1');

afterEach(() => {
  vi.unstubAllGlobals();
  setConfig({});
});

it('does not enable debug responses in ordinary builds, regardless of runtime selectors', () => {
  setConfig({ release: false });
  for (const env of [hosted, local, { ...local, FLAREBASE_TEST: '1', FLAREBASE_LOCAL_DEV_BUILD: 'true' }]) {
    expect(mayReturnAuthDebugSecret(env, loopback, true)).toBe(false);
  }
});

it('limits the local delivery fallback to an opted-in non-release loopback request', () => {
  vi.stubGlobal('FLAREBASE_LOCAL_DEV_BUILD', true);
  setConfig({ release: false });
  expect(mayReturnAuthDebugSecret(local, loopback, true)).toBe(true);
  expect(mayReturnAuthDebugSecret(local, request('[::1]', '::1'), true)).toBe(true);
  expect(mayReturnAuthDebugSecret(local, loopback)).toBe(false);
  expect(mayReturnAuthDebugSecret(hosted, loopback, true)).toBe(false);
  expect(mayReturnAuthDebugSecret(local, request('app.example.test', '127.0.0.1'), true)).toBe(false);
  expect(mayReturnAuthDebugSecret(local, request('localhost', '192.0.2.1'), true)).toBe(false);
  expect(mayReturnAuthDebugSecret(local, new Request('http://localhost/'), true)).toBe(false);
  setConfig({ release: true });
  expect(mayReturnAuthDebugSecret(local, loopback, true)).toBe(false);
});

it('preserves the separate test-build opt-in without granting it to a local build', () => {
  vi.stubGlobal('FLAREBASE_TEST_BUILD', true);
  expect(mayReturnAuthDebugSecret(hosted, loopback)).toBe(false);
  expect(mayReturnAuthDebugSecret({ ...hosted, FLAREBASE_TEST: '1' }, loopback)).toBe(true);
});
