import { describe, expect, it } from 'vitest';
import { resolveRouteDomain, routeDomains } from '../lib/route-domains.js';

describe('route domain registry', () => {
  it.each(routeDomains)('selects the domain for $mount ($dispatch)', (domain) => {
    const path = domain.dispatch ?? domain.mount;
    // Also catches duplicate dispatch paths: both entries must be reachable.
    expect(resolveRouteDomain(path)).toBe(domain);
    if (!domain.exact) expect(resolveRouteDomain(`${path}/_probe`)).toBe(domain);
  });

  it.each([
    ['/api/auth/admin/users', '/api/auth/admin', '/api/auth/admin'],
    ['/api/auth/oauth/github', '/api/auth/oauth', '/api/auth/oauth'],
    ['/api/auth/administrator', '/api/auth', '/api/auth'],
    ['/api/auth/oauth2', '/api/auth', '/api/auth'],
    ['/api/db/tables/posts', '/api/db/tables', '/api/db'],
    ['/api/db/tables2', '/api/db', '/api/db'],
    ['/api/health', '/api/health', '/api'],
  ])('dispatches %s to domain %s mounted at %s', (pathname, path, mount) => {
    const domain = resolveRouteDomain(pathname);
    expect(domain).toBeDefined();
    expect(domain?.dispatch ?? domain?.mount).toBe(path);
    expect(domain?.mount).toBe(mount);
  });

  it.each([
    '/', '/admin', '/api', '/api/authentication', '/admin/apiaries', '/api/healthz', '/api/health/',
  ])('leaves %s to the core app', (pathname) => {
    expect(resolveRouteDomain(pathname)).toBeUndefined();
  });
});
