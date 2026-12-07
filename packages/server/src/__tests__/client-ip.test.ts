import { describe, expect, it } from 'vitest';
import { getTrustedClientIp } from '../lib/client-ip.js';

function requestHeaders(headers: Record<string, string>) {
  const normalized = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    header(name: string) {
      return normalized.get(name.toLowerCase());
    },
  };
}

describe('trusted client IP runtime boundary', () => {
  const forged = requestHeaders({
    'cf-connecting-ip': '127.0.0.1',
    'x-forwarded-for': '10.0.0.8',
  });

  it('fails closed when the CLI runtime mode is absent or invalid', () => {
    expect(getTrustedClientIp({}, forged)).toBeUndefined();
    expect(getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: 'typo' }, forged)).toBeUndefined();
  });

  it('preserves Cloudflare and CLI local-development CF header behavior', () => {
    expect(getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: 'cloudflare' }, forged)).toBe('127.0.0.1');
    expect(getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: 'local-development' }, forged)).toBe('127.0.0.1');
  });


  it('ignores client-supplied forwarding headers in direct self-hosted mode', () => {
    expect(getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: 'self-hosted' }, forged)).toBeUndefined();
  });

  it('does not let a forged CF header satisfy a loopback-only anonymous-auth rule', () => {
    const ip = getTrustedClientIp({ FLAREBASE_RUNTIME_MODE: 'self-hosted' }, forged);
    const loopbackOnlyAnonymousAuth = ip === '::1' || ip?.startsWith('127.') === true;
    expect(loopbackOnlyAnonymousAuth).toBe(false);
  });
});
