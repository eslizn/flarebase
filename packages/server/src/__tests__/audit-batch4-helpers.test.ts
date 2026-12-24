import { describe, expect, it } from 'vitest';
import {
  ensureAuthActionAllowed,
  normalizeOptionalRole,
  normalizePhone,
  type AuthAccessAction,
} from '../lib/auth-helpers.js';
import { parseDurationSeconds } from '../lib/jwt.js';
import { setConfig } from '../lib/runtime-config.js';
import { parseDurationMs } from '../routes/storage.js';

describe('Audit Batch 4 shared server helpers', () => {
  it('normalizes optional roles and preserves custom error slugs', () => {
    expect(normalizeOptionalRole(undefined)).toBeUndefined();
    expect(normalizeOptionalRole('  admin  ')).toBe('admin');
    expect(() => normalizeOptionalRole('   ', 'validation-failed')).toThrowError(
      expect.objectContaining({ status: 400, slug: 'validation-failed' }),
    );
    expect(() => normalizeOptionalRole('a'.repeat(101), 'validation-failed')).toThrowError(
      expect.objectContaining({ status: 400, slug: 'validation-failed' }),
    );
  });

  it('normalizes E.164 phone numbers and preserves invalid-phone slug', () => {
    expect(normalizePhone('+1 (555) 123-4567')).toBe('+15551234567');
    expect(() => normalizePhone('555-1234', 'invalid-phone')).toThrowError(
      expect.objectContaining({ status: 400, slug: 'invalid-phone' }),
    );
  });

  it('enforces auth access rules via ensureAuthActionAllowed', async () => {
    const action: AuthAccessAction = 'signIn';
    setConfig({
      auth: {
        access: {
          [action]: (_input, ctx) => ctx.auth?.role === 'admin',
        },
      },
    });
    const baseCtx = {
      env: {} as never,
      req: { raw: new Request('https://example.test/api/auth/signin') },
    };
    try {
      await expect(
        ensureAuthActionAllowed({ ...baseCtx, get: () => null }, action, null),
      ).rejects.toMatchObject({ status: 403, slug: 'action-not-allowed' });
      await expect(
        ensureAuthActionAllowed(
          { ...baseCtx, get: () => ({ id: 'u-1', role: 'admin' }) },
          action,
          null,
        ),
      ).resolves.toBeUndefined();
    } finally {
      setConfig({});
    }
  });

  it('clarifies seconds vs milliseconds in parseDurationSeconds and parseDurationMs', () => {
    expect(parseDurationSeconds('15m')).toBe(900);
    expect(parseDurationMs('15m')).toBe(900_000);
    expect(() => parseDurationSeconds('invalid')).toThrow(/Invalid duration/);
    expect(parseDurationMs('invalid')).toBe(3_600_000);
  });
});
