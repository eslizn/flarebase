import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { defineConfig, FlareBaseError } from '@flarebase/shared';
import { hashOtpSecret } from '@flarebase/shared/auth-secrets';

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    ensureAuthSchema: vi.fn<() => Promise<void>>(),
    adminExists: vi.fn<() => Promise<boolean>>(),
    createFirstAdmin: vi.fn<() => Promise<boolean>>(),
    getUserById: vi.fn<(id: string) => Promise<Record<string, unknown> | null>>(),
    lookupEmail: vi.fn<(email: string) => Promise<Record<string, unknown> | null>>(),
    getAuthChallenge: vi.fn<() => Promise<Record<string, unknown> | null>>(),
    consumeAuthChallenge: vi.fn<() => Promise<Record<string, unknown> | null>>(),
    recordAuthChallengeFailure: vi.fn<() => Promise<Record<string, unknown> | null>>(),
    getMfaFactor: vi.fn<() => Promise<Record<string, unknown> | null>>(),
    getMfaFactorByUser: vi.fn<() => Promise<Record<string, unknown> | null>>(),
    listVerifiedMfaFactors: vi.fn<() => Promise<Array<Record<string, unknown>>>>(),
    verifyMfaFactorWithTotpCounter: vi.fn<() => Promise<void>>(),
    updateMfaFactorSecret: vi.fn<() => Promise<void>>(),
    consumeTotpReplayCounter: vi.fn<() => Promise<void>>(),
    completeMfaTotpChallenge: vi.fn<() => Promise<void>>(),
    completeMfaRecoveryChallenge: vi.fn<() => Promise<void>>(),
    replaceRecoveryCodes: vi.fn<() => Promise<void>>(),
    deleteMfaFactor: vi.fn<() => Promise<void>>(),
    disableMfa: vi.fn<() => Promise<void>>(),
    updateUser: vi.fn<() => Promise<void>>(),
    createSession: vi.fn<() => Promise<void>>(),
    createSessionWithLimit: vi.fn<() => Promise<void>>(),
    listUserSessions: vi.fn<() => Promise<Array<Record<string, unknown>>>>(),
  },
}));

vi.mock('../lib/auth-db.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth-db.js')>('../lib/auth-db.js');
  return {
    ...actual,
    resolveAuthDb: () => mockDb,
  };
});

import type { HonoEnv } from '../lib/hono.js';
import type { AuthContext } from '../middleware/auth.js';
import type { Env } from '../types.js';
import { setConfig } from '../lib/runtime-config.js';
import { counter } from '../middleware/rate-limit.js';
import { encryptSecret, generateTOTPSecret } from '../lib/totp.js';
import { bindAuthRecords } from '../lib/cloudflare/database/d1-auth-records.js';
import { storageRoute } from '../routes/storage.js';
import { adminAuthRoute } from '../routes/admin-auth.js';
import { kvRoute } from '../routes/kv.js';
import { vectorizeRoute } from '../routes/vectorize.js';
import { pushRoute } from '../routes/push.js';
import { analyticsApi } from '../routes/analytics-api.js';
import { adminRoute } from '../routes/admin.js';
import { authRoute } from '../routes/auth.js';

const USER_SECRET_CURR = 'wave2-current-user-secret-0123456789';
const USER_SECRET_OLD = 'wave2-previous-user-secret-0123456789';
const ADMIN_SECRET = 'wave2-admin-secret-0123456789';

function createExecCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

function wrapWithErrorHandler(
  route: typeof authRoute | typeof storageRoute | typeof analyticsApi,
  testAuth?: AuthContext | null,
): OpenAPIHono<HonoEnv> {
  const app = new OpenAPIHono<HonoEnv>();
  app.onError((err, c) => {
    if (err instanceof FlareBaseError) {
      return c.json({ code: err.code, message: err.message, slug: err.slug }, err.code as 401);
    }
    return c.json({ code: 500, message: err instanceof Error ? err.message : 'Internal error' }, 500);
  });
  if (testAuth !== undefined) {
    app.use('*', async (c, next) => {
      c.set('auth', testAuth);
      await next();
    });
  }
  app.route('/', route as unknown as OpenAPIHono<HonoEnv>);
  return app;
}

async function generateTotpForCounter(base32Secret: string, stepCounter: number): Promise<string> {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = base32Secret.replace(/=+$/, '').toUpperCase();
  const bits = Array.from(clean)
    .map((ch) => alphabet.indexOf(ch).toString(2).padStart(5, '0'))
    .join('');
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }
  const counterBytes = new Uint8Array(8);
  new DataView(counterBytes.buffer).setBigUint64(0, BigInt(stepCounter));
  const key = await crypto.subtle.importKey(
    'raw',
    bytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBytes));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return (binary % 1_000_000).toString().padStart(6, '0');
}

function resetMockDb(): void {
  mockDb.ensureAuthSchema.mockReset().mockResolvedValue(undefined);
  mockDb.adminExists.mockReset().mockResolvedValue(false);
  mockDb.createFirstAdmin.mockReset().mockResolvedValue(true);
  mockDb.getUserById.mockReset().mockResolvedValue(null);
  mockDb.lookupEmail.mockReset().mockResolvedValue(null);
  mockDb.getAuthChallenge.mockReset().mockResolvedValue(null);
  mockDb.consumeAuthChallenge.mockReset().mockResolvedValue(null);
  mockDb.recordAuthChallengeFailure.mockReset().mockResolvedValue(null);
  mockDb.getMfaFactor.mockReset().mockResolvedValue(null);
  mockDb.getMfaFactorByUser.mockReset().mockResolvedValue(null);
  mockDb.listVerifiedMfaFactors.mockReset().mockResolvedValue([]);
  mockDb.verifyMfaFactorWithTotpCounter.mockReset().mockResolvedValue(undefined);
  mockDb.updateMfaFactorSecret.mockReset().mockResolvedValue(undefined);
  mockDb.consumeTotpReplayCounter.mockReset().mockResolvedValue(undefined);
  mockDb.completeMfaTotpChallenge.mockReset().mockResolvedValue(undefined);
  mockDb.completeMfaRecoveryChallenge.mockReset().mockResolvedValue(undefined);
  mockDb.replaceRecoveryCodes.mockReset().mockResolvedValue(undefined);
  mockDb.deleteMfaFactor.mockReset().mockResolvedValue(undefined);
  mockDb.disableMfa.mockReset().mockResolvedValue(undefined);
  mockDb.updateUser.mockReset().mockResolvedValue(undefined);
  mockDb.createSession.mockReset().mockResolvedValue(undefined);
  mockDb.createSessionWithLimit.mockReset().mockResolvedValue(undefined);
  mockDb.listUserSessions.mockReset().mockResolvedValue([]);
}

describe('Wave 2 security fixes', () => {
  beforeEach(() => {
    counter.reset();
    resetMockDb();
    setConfig(defineConfig({
      release: true,
      storage: { buckets: { media: {} } },
      kv: { cache: { binding: 'CACHE_KV' } },
      vectorize: { docs: { binding: 'DOCS_INDEX', dimensions: 3, metric: 'cosine' } },
      auth: { emailAuth: true, emailOtp: { enabled: true }, mfa: { totp: true } },
    }));
  });

  describe('Service Key 401 when provided without configured serviceKeys', () => {
    const env = { DB: {} } as unknown as Env;
    const ctx = createExecCtx();
    const keyHeader = { 'X-FlareBase-Service-Key': 'supplied-unconfigured-key' };

    it('rejects unconfigured Service Keys with 401 on storage, admin-auth, kv, vectorize, push, and analytics-api', async () => {
      const storageRes = await wrapWithErrorHandler(storageRoute).fetch(
        new Request('https://api.example.test/media/signed-upload-url', {
          method: 'POST',
          headers: { ...keyHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'secret.txt' }),
        }),
        env,
        ctx,
      );
      expect(storageRes.status).toBe(401);

      const adminAuthRes = await adminAuthRoute.fetch(
        new Request('https://api.example.test/users/u-1', { headers: keyHeader }),
        env,
        ctx,
      );
      expect(adminAuthRes.status).toBe(401);

      const kvRes = await kvRoute.fetch(
        new Request('https://api.example.test/cache', {
          method: 'POST',
          headers: { ...keyHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'get', key: 'k1' }),
        }),
        env,
        ctx,
      );
      expect(kvRes.status).toBe(401);

      const vectorRes = await vectorizeRoute.fetch(
        new Request('https://api.example.test/docs', {
          method: 'POST',
          headers: { ...keyHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'search', vector: [0.1, 0.2, 0.3] }),
        }),
        env,
        ctx,
      );
      expect(vectorRes.status).toBe(401);

      const pushRes = await pushRoute.fetch(
        new Request('https://api.example.test/send', {
          method: 'POST',
          headers: { ...keyHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ userId: 'u-1', payload: { title: 'hi', body: 'msg' } }),
        }),
        env,
        ctx,
      );
      expect(pushRes.status).toBe(401);

      const analyticsRes = await wrapWithErrorHandler(analyticsApi).fetch(
        new Request('https://api.example.test/query', { headers: keyHeader }),
        env,
        ctx,
      );
      expect(analyticsRes.status).toBe(401);
    });
  });

  describe('Admin setup fast-fail & atomic deleteAdmin guard', () => {
    it('fails fast in adminSetup when admin already exists without calling createFirstAdmin', async () => {
      mockDb.adminExists.mockResolvedValueOnce(true);
      const res = await adminRoute.fetch(
        new Request('https://api.example.test/setup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'admin@example.com', password: 'StrongPassword123!' }),
        }),
        { DB: {}, JWT_ADMIN_SECRET: ADMIN_SECRET } as unknown as Env,
        createExecCtx(),
      );
      expect(res.status).toBe(400);
      expect(mockDb.createFirstAdmin).not.toHaveBeenCalled();
    });

    it('uses atomic sole-admin COUNT guard inside batchWithLock in deleteAdmin', async () => {
      const statements: Array<{ sql: string; params?: unknown[] }> = [];
      let remainingRow: { id: string } | null = { id: 'admin-1' };
      const records = bindAuthRecords({
        async query<T = Record<string, unknown>>(): Promise<T[]> {
          return [];
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          return remainingRow as T | null;
        },
        async run(): Promise<void> {},
        async compareAndSwapAdminSession(): Promise<boolean> {
          return false;
        },
        async compareAndSwapUserSession(): Promise<boolean> {
          return false;
        },
        async createSessionWithLimit(): Promise<void> {},
        async batch(stmts: { sql: string; params?: unknown[] }[]): Promise<void> {
          statements.push(...stmts);
        },
        async batchWithLock(_lockKey: string | string[], stmts: { sql: string; params?: unknown[] }[]): Promise<void> {
          statements.push(...stmts);
        },
      });

      const deletedSole = await records.deleteAdmin('admin-1');
      expect(deletedSole).toBe(false);
      expect(statements[0]?.sql).toContain('DELETE FROM _admins WHERE id = ? AND (SELECT COUNT(*) FROM _admins) > 1');

      remainingRow = null;
      const deletedSecond = await records.deleteAdmin('admin-2');
      expect(deletedSecond).toBe(true);
    });
  });

  describe('Auth route hardening', () => {
    it('omits appMetadata from GET /me response', async () => {
      mockDb.getUserById.mockResolvedValueOnce({
        id: 'u-me',
        email: 'me@example.com',
        role: 'user',
        verified: 1,
        disabled: 0,
        status: 'active',
        metadata: JSON.stringify({ theme: 'dark' }),
        appMetadata: JSON.stringify({ internalTier: 'enterprise' }),
        customClaims: JSON.stringify({ org: 'acme' }),
      });

      const app = wrapWithErrorHandler(authRoute, { id: 'u-me', role: 'user', isAnonymous: false, meta: {} });
      const res = await app.fetch(
        new Request('https://api.example.test/me'),
        { DB: {}, JWT_USER_SECRET: USER_SECRET_CURR } as unknown as Env,
        createExecCtx(),
      );
      expect(res.status).toBe(200);
      const data = await res.json() as { user: Record<string, unknown> };
      expect(data.user.id).toBe('u-me');
      expect(data.user.metadata).toEqual({ theme: 'dark' });
      expect(data.user).not.toHaveProperty('appMetadata');
    });

    it('returns 403 auth-method-disabled on signup, signin, and link/email when auth.emailAuth is false', async () => {
      setConfig(defineConfig({ release: true, auth: { emailAuth: false } }));
      const env = { DB: {}, JWT_USER_SECRET: USER_SECRET_CURR } as unknown as Env;
      const ctx = createExecCtx();

      const signupRes = await authRoute.fetch(
        new Request('https://api.example.test/signup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
        }),
        env,
        ctx,
      );
      expect(signupRes.status).toBe(403);
      expect((await signupRes.json() as { slug?: string }).slug).toBe('auth-method-disabled');

      const signinRes = await authRoute.fetch(
        new Request('https://api.example.test/signin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
        }),
        env,
        ctx,
      );
      expect(signinRes.status).toBe(403);
      expect((await signinRes.json() as { slug?: string }).slug).toBe('auth-method-disabled');

      const linkRes = await wrapWithErrorHandler(authRoute, { id: 'u-1', role: 'user', isAnonymous: true, meta: {} }).fetch(
        new Request('https://api.example.test/link/email', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
        }),
        env,
        ctx,
      );
      expect(linkRes.status).toBe(403);
      expect((await linkRes.json() as { slug?: string }).slug).toBe('auth-method-disabled');
    });

    it('honors authRateLimitBypass when valid auth bypass Service Key hits signup and signin', async () => {
      setConfig(defineConfig({
        release: true,
        auth: { emailAuth: true },
        rateLimiting: {
          authSignup: { requests: 1, window: '1m' },
          authSignin: { requests: 1, window: '1m' },
        },
        serviceKeys: {
          keys: [
            {
              kid: 'auth-bypass',
              tier: 'scoped',
              scopes: ['auth:*:*:bypass'],
              secretSource: 'inline',
              inlineSecret: 'jb_auth-bypass_secret123',
            },
          ],
        },
      }));
      const env = { DB: {}, JWT_USER_SECRET: USER_SECRET_CURR } as unknown as Env;
      const ctx = createExecCtx();
      const headers = {
        'content-type': 'application/json',
        'X-FlareBase-Service-Key': 'jb_auth-bypass_secret123',
      };

      for (let i = 0; i < 3; i++) {
        mockDb.lookupEmail.mockResolvedValueOnce({ userId: 'existing-u' });
        const signupRes = await authRoute.fetch(
          new Request('https://api.example.test/signup', {
            method: 'POST',
            headers,
            body: JSON.stringify({ email: 'dup@example.com', password: 'Password123!' }),
          }),
          env,
          ctx,
        );
        expect(signupRes.status).toBe(409);

        mockDb.lookupEmail.mockResolvedValueOnce(null);
        const signinRes = await authRoute.fetch(
          new Request('https://api.example.test/signin', {
            method: 'POST',
            headers,
            body: JSON.stringify({ email: 'nobody@example.com', password: 'Password123!' }),
          }),
          env,
          ctx,
        );
        expect(signinRes.status).toBe(401);
      }
    });

    it('enforces 429 MFA ticket lockout before verifying TOTP or recovery codes', async () => {
      const env = { DB: {}, JWT_USER_SECRET: USER_SECRET_CURR } as unknown as Env;
      const ctx = createExecCtx();

      mockDb.getAuthChallenge.mockResolvedValueOnce({
        userId: 'u-mfa',
        attempts: 5,
        maxAttempts: 5,
      });
      const totpRes = await authRoute.fetch(
        new Request('https://api.example.test/mfa/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mfaTicket: 'ticket-1', code: '000000' }),
        }),
        env,
        ctx,
      );
      expect(totpRes.status).toBe(429);
      expect(mockDb.completeMfaTotpChallenge).not.toHaveBeenCalled();

      mockDb.getAuthChallenge.mockResolvedValueOnce({
        userId: 'u-mfa',
        attempts: 5,
        maxAttempts: 5,
      });
      const recRes = await authRoute.fetch(
        new Request('https://api.example.test/mfa/recovery', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mfaTicket: 'ticket-1', recoveryCode: 'abcd1234' }),
        }),
        env,
        ctx,
      );
      expect(recRes.status).toBe(429);
      expect(mockDb.completeMfaRecoveryChallenge).not.toHaveBeenCalled();
    });

    it('supports JWT_USER_SECRET_OLD fallback for email OTP and TOTP with unified replayScope and replay counter recording', async () => {
      const env = {
        DB: {},
        JWT_USER_SECRET: USER_SECRET_CURR,
        JWT_USER_SECRET_OLD: USER_SECRET_OLD,
      } as unknown as Env;
      const ctx = createExecCtx();

      // 1) Email OTP hashed under JWT_USER_SECRET_OLD
      const oldOtpHash = await hashOtpSecret('654321', USER_SECRET_OLD);
      mockDb.getAuthChallenge.mockResolvedValueOnce({
        userId: 'u-otp',
        attempts: 0,
        maxAttempts: 5,
        secretHash: oldOtpHash,
      });
      mockDb.consumeAuthChallenge.mockResolvedValueOnce({ userId: 'u-otp' });
      mockDb.getUserById.mockResolvedValueOnce({
        id: 'u-otp',
        email: 'otp@example.com',
        verified: 1,
        disabled: 0,
        status: 'active',
        role: 'user',
      });
      mockDb.getUserById.mockResolvedValueOnce({
        id: 'u-otp',
        email: 'otp@example.com',
        verified: 1,
        disabled: 0,
        status: 'active',
        role: 'user',
      });

      const otpRes = await authRoute.fetch(
        new Request('https://api.example.test/verify-email-otp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'otp@example.com', code: '654321' }),
        }),
        env,
        ctx,
      );
      expect(otpRes.status).toBe(200);

      // 2) TOTP secret encrypted under JWT_USER_SECRET_OLD triggers lazy re-encryption & unified replayScope
      const plainTotpSecret = generateTOTPSecret();
      const encryptedWithOld = await encryptSecret(plainTotpSecret, USER_SECRET_OLD);
      const stepCounter = Math.floor(Date.now() / 1000 / 30);
      const code = await generateTotpForCounter(plainTotpSecret, stepCounter);

      mockDb.getMfaFactorByUser.mockResolvedValueOnce({
        id: 'factor-1',
        userId: 'u-totp',
        type: 'totp',
        verified: 1,
        secret: encryptedWithOld,
      });
      mockDb.getUserById.mockResolvedValueOnce({
        id: 'u-totp',
        email: 'totp@example.com',
        verified: 1,
        disabled: 0,
        status: 'active',
        role: 'user',
      });

      const authedApp = wrapWithErrorHandler(authRoute, { id: 'u-totp', role: 'user', isAnonymous: false, meta: {} });
      const regenRes = await authedApp.fetch(
        new Request('https://api.example.test/mfa/recovery-codes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
        }),
        env,
        ctx,
      );
      expect(regenRes.status).toBe(200);
      expect(mockDb.updateMfaFactorSecret).toHaveBeenCalledTimes(1);
      expect(mockDb.consumeTotpReplayCounter).toHaveBeenCalledWith({
        userId: 'u-totp',
        replayScope: 'totp:u-totp:factor-1',
        counter: stepCounter,
      });
    });

    it('writes totp-replay guard statement in bindAuthRecords.consumeTotpReplayCounter', async () => {
      const statements: Array<{ sql: string; params?: unknown[] }> = [];
      const records = bindAuthRecords({
        async query<T = Record<string, unknown>>(): Promise<T[]> {
          return [];
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          return { consumptionId: 'attempt-1' } as T;
        },
        async run(): Promise<void> {},
        async compareAndSwapAdminSession(): Promise<boolean> {
          return false;
        },
        async compareAndSwapUserSession(): Promise<boolean> {
          return false;
        },
        async createSessionWithLimit(): Promise<void> {},
        async batch(stmts: { sql: string; params?: unknown[] }[]): Promise<void> {
          statements.push(...stmts);
        },
        async batchWithLock(_lockKey: string | string[], stmts: { sql: string; params?: unknown[] }[]): Promise<void> {
          statements.push(...stmts);
        },
      });

      await records.consumeTotpReplayCounter({
        userId: 'u-totp',
        replayScope: 'totp:u-totp:factor-1',
        counter: 123456,
      });
      expect(statements[0]?.sql).toContain("INSERT INTO _auth_challenges");
      expect(statements[0]?.sql).toContain("'totp-replay'");
      expect(statements[0]?.params).toContain('totp:u-totp:factor-1');
    });
  });
});
