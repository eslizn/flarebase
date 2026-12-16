import { describe, expect, it } from 'vitest';
import { isAdminEnabled, resolveAdminFaviconTarget, resolveAdminRedirectTarget } from '../lib/admin-routing.js';

describe('admin routing redirects', () => {
  const adminOrigin = 'https://room-realtime-suite-admin.pages.dev';

  it('redirects worker root to the external admin origin', () => {
    expect(resolveAdminRedirectTarget('https://suite.example.workers.dev/', adminOrigin))
      .toBe('https://room-realtime-suite-admin.pages.dev/');
  });

  it('maps /admin deep links to root-based admin routes', () => {
    expect(
      resolveAdminRedirectTarget(
        'https://suite.example.workers.dev/admin/database/tables?limit=25',
        adminOrigin,
      ),
    ).toBe('https://room-realtime-suite-admin.pages.dev/database/tables?limit=25');
  });

  it('keeps favicon redirects on the external admin origin', () => {
    expect(resolveAdminFaviconTarget(adminOrigin))
      .toBe('https://room-realtime-suite-admin.pages.dev/favicon.svg');
  });

  it('returns null when external admin origin is not configured', () => {
    expect(resolveAdminRedirectTarget('https://suite.example.workers.dev/admin', undefined))
      .toBeNull();
    expect(resolveAdminFaviconTarget(undefined)).toBeNull();
  });

  it('neutralizes protocol-relative slashes and rejects backslashes in redirect targets', () => {
    expect(resolveAdminRedirectTarget('https://suite.example.workers.dev//evil.com/path', adminOrigin))
      .toBe('https://room-realtime-suite-admin.pages.dev/evil.com/path');
    expect(resolveAdminRedirectTarget('https://suite.example.workers.dev/admin//evil.com', adminOrigin))
      .toBe('https://room-realtime-suite-admin.pages.dev/evil.com');
    expect(resolveAdminRedirectTarget('https://suite.example.workers.dev/admin/\\evil.com', adminOrigin))
      .toBeNull();
  });
});

describe('isAdminEnabled', () => {
  it('defaults to true when neither env nor config overrides it', () => {
    expect(isAdminEnabled()).toBe(true);
    expect(isAdminEnabled({}, {})).toBe(true);
  });

  it('respects FLAREBASE_ADMIN_ENABLED falsy and truthy strings over config', () => {
    for (const falsy of ['false', 'FALSE', '0', 'off', 'no', ' false ']) {
      expect(isAdminEnabled({ FLAREBASE_ADMIN_ENABLED: falsy }, { admin: { enabled: true } })).toBe(false);
    }
    for (const truthy of ['true', 'TRUE', '1', 'on', 'yes']) {
      expect(isAdminEnabled({ FLAREBASE_ADMIN_ENABLED: truthy }, { admin: { enabled: false } })).toBe(true);
    }
  });

  it('falls back to config.admin.enabled when env var is unset or empty', () => {
    expect(isAdminEnabled({}, { admin: { enabled: false } })).toBe(false);
    expect(isAdminEnabled({ FLAREBASE_ADMIN_ENABLED: '   ' }, { admin: { enabled: false } })).toBe(false);
    expect(isAdminEnabled({}, { admin: { enabled: true } })).toBe(true);
  });
});
