import { requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { counter } from '../../middleware/rate-limit.js';
import { getUserSecret, createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { generateId } from '../../lib/uuid.js';
import { verifyPassword } from '../../lib/password.js';
import {
  generateTOTPSecret,
  generateTOTPUri,
  verifyTOTPWithCounter,
  generateRecoveryCodes,
  encryptSecret,
} from '../../lib/totp.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  decryptTotpFactorSecret,
  executeAuthHook,
  getAppName,
  getAuthDb,
  getClientIP,
  getMfaConfig,
  hashRecoveryCode,
  requireAuth,
  verifyRecoveryCode,
} from './shared.js';

export function registerAuthMfaRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── MFA/TOTP Routes ───

  // POST /mfa/totp/enroll — enroll new TOTP factor (authenticated)
  const mfaTotpEnroll = createRoute({
    operationId: 'authMfaTotpEnroll',
    method: 'post',
    path: '/mfa/totp/enroll',
    tags: ['client'],
    summary: 'Enroll new TOTP factor',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaTotpEnroll, async (c) => {
    const userId = requireAuth(c.get('auth'));
    await ensureAuthActionAllowed(c, 'mfaTotpEnroll', { userId });
    const db = getAuthDb(c);

    const mfaCfg = getMfaConfig(c.env);
    if (!mfaCfg?.totp) throw new FlareBaseError(404, 'TOTP MFA is not enabled.', undefined, 'feature-not-enabled');

    // Check if user already has a verified TOTP factor
    const existing = await db.getMfaFactorByUser(userId, 'totp');
    if (existing && existing.verified) {
      throw new FlareBaseError(409, 'TOTP factor already enrolled. Disable it first to re-enroll.', undefined, 'mfa-already-enrolled');
    }

    // Delete any unverified (pending) factors
    await db.deleteUnverifiedMfaFactors(userId, 'totp');

    // Generate TOTP secret
    const secret = generateTOTPSecret();
    const encryptedSecret = await encryptSecret(secret, getUserSecret(c.env));

    // Get user email for QR code URI
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');

    const appName = getAppName(c.env);
    const qrCodeUri = generateTOTPUri(secret, (user.email as string) || userId, appName);

    // Create factor (unverified)
    const factorId = generateId();
    await db.createMfaFactor({
      id: factorId,
      userId,
      type: 'totp',
      secret: encryptedSecret,
    });

    // Generate recovery codes
    const recoveryCodes = generateRecoveryCodes(8);
    const hashedCodes: { id: string; codeHash: string }[] = [];
    for (const code of recoveryCodes) {
      hashedCodes.push({ id: generateId(), codeHash: await hashRecoveryCode(code) });
    }
    await db.replaceRecoveryCodes(userId, hashedCodes);

    return c.json({
      factorId,
      secret,
      qrCodeUri,
      recoveryCodes,
    });
  });

  // POST /mfa/totp/verify — confirm TOTP enrollment (authenticated)
  const mfaTotpVerify = createRoute({
    operationId: 'authMfaTotpVerify',
    method: 'post',
    path: '/mfa/totp/verify',
    tags: ['client'],
    summary: 'Confirm TOTP enrollment with code',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        factorId: z.string(),
        code: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaTotpVerify, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const body = await c.req.json<{ factorId: string; code: string }>();
    if (!body.factorId || !body.code) {
      throw new FlareBaseError(400, 'factorId and code are required.', undefined, 'invalid-input');
    }
    await ensureAuthActionAllowed(c, 'mfaTotpVerify', {
      factorId: body.factorId,
      code: body.code,
      userId,
    });
    const db = getAuthDb(c);

    const factor = await db.getMfaFactorForUser(body.factorId, userId);
    if (!factor) throw new FlareBaseError(404, 'TOTP factor not found.', undefined, 'not-found');
    if (factor.verified) throw new FlareBaseError(400, 'TOTP factor is already verified.', undefined, 'mfa-already-enrolled');

    // Decrypt and verify TOTP code
    const secret = await decryptTotpFactorSecret(c.env, db, factor);
    const { valid, counter } = await verifyTOTPWithCounter(secret, body.code);
    if (!valid) throw new FlareBaseError(400, 'Invalid TOTP code. Please try again.', undefined, 'invalid-totp');
    try {
      await db.verifyMfaFactorWithTotpCounter({
        factorId: body.factorId,
        userId,
        replayScope: `totp:${userId}:${body.factorId}`,
        counter,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'TOTP_REPLAY_OR_FACTOR_CONFLICT') {
        throw new FlareBaseError(401, 'This code was already used. Wait for the next code.', undefined, 'invalid-totp');
      }
      throw error;
    }

    return c.json({ ok: true });
  });

  // POST /mfa/verify — verify TOTP code during signin (mfaTicket-based)
  const mfaVerify = createRoute({
    operationId: 'authMfaVerify',
    method: 'post',
    path: '/mfa/verify',
    tags: ['client'],
    summary: 'Verify MFA code during signin',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        mfaTicket: z.string(),
        code: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired MFA ticket', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'MFA verification failed', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaVerify, async (c) => {
    const body = await c.req.json<{ mfaTicket: string; code: string }>();
    if (!body.mfaTicket || !body.code) {
      throw new FlareBaseError(400, 'mfaTicket and code are required.', undefined, 'invalid-input');
    }
    await ensureAuthActionAllowed(c, 'mfaVerify', {
      mfaTicket: body.mfaTicket,
      code: body.code,
    });

    const db = getAuthDb(c);
    const ticketData = await db.getAuthChallenge('mfa-ticket', body.mfaTicket);

    if (!ticketData) {
      throw new FlareBaseError(400, 'Invalid or expired MFA ticket.', undefined, 'invalid-token');
    }
    if (ticketData.attempts >= ticketData.maxAttempts) {
      throw new FlareBaseError(429, 'Too many failed MFA attempts. Please try again later.', undefined, 'rate-limited');
    }

    if (!getMfaConfig(c.env)?.totp) {
      throw new FlareBaseError(400, 'TOTP MFA is not enabled.', undefined, 'mfa-disabled');
    }
    const { userId } = ticketData;
    if (!userId) throw new FlareBaseError(400, 'Invalid MFA ticket owner.', undefined, 'invalid-token');
    if (c.get('authRateLimitBypass') !== true && !counter.check(`mfa-verify:${userId}`, 10, 300)) {
      throw new FlareBaseError(429, 'Too many failed MFA attempts. Please try again later.', undefined, 'rate-limited');
    }
    const ip = getClientIP(c.env, c.req.raw);

    // Get verified TOTP factor
    const factor = await db.getMfaFactorByUser(userId, 'totp');
    if (!factor || !factor.verified) throw new FlareBaseError(400, 'No verified TOTP factor found.', undefined, 'invalid-input');

    // Disabled check
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'Account is disabled.', undefined, 'account-disabled');
    }

    // Decrypt and verify
    const secret = await decryptTotpFactorSecret(c.env, db, factor);
    const { valid, counter: totpCounter } = await verifyTOTPWithCounter(secret, body.code);
    if (!valid) {
      await db.recordAuthChallengeFailure('mfa-ticket', body.mfaTicket);
      throw new FlareBaseError(401, 'Invalid TOTP code.', undefined, 'invalid-totp');
    }
    try {
      await db.completeMfaTotpChallenge({
        ticket: body.mfaTicket,
        userId,
        replayScope: `totp:${userId}:${String(factor.id)}`,
        counter: totpCounter,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'MFA_TOTP_CHALLENGE_CONFLICT') {
        throw new FlareBaseError(401, 'MFA ticket or code was already used.', undefined, 'invalid-totp');
      }
      throw error;
    }

    // MFA passed — create session
    await db.cleanExpiredSessionsForUser(userId);
    const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

    // afterSignIn hook — non-blocking
    requireRequestBackground(c).waitUntil(
      executeAuthHook(c.env, requireRequestBackground(c), 'afterSignIn', authView.sanitizeUser(user), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
    );

    return sessionResponse(c, {
      user: authView.sanitizeUser(user),
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

  // POST /mfa/recovery — use recovery code during signin (mfaTicket-based)
  const mfaRecovery = createRoute({
    operationId: 'authMfaRecovery',
    method: 'post',
    path: '/mfa/recovery',
    tags: ['client'],
    summary: 'Use recovery code during MFA signin',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        mfaTicket: z.string(),
        recoveryCode: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired MFA ticket', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Recovery code verification failed', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaRecovery, async (c) => {
    const body = await c.req.json<{ mfaTicket: string; recoveryCode: string }>();
    if (!body.mfaTicket || !body.recoveryCode) {
      throw new FlareBaseError(400, 'mfaTicket and recoveryCode are required.', undefined, 'invalid-input');
    }
    await ensureAuthActionAllowed(c, 'mfaRecovery', {
      mfaTicket: body.mfaTicket,
      recoveryCode: body.recoveryCode,
    });

    const db = getAuthDb(c);
    const ticketData = await db.getAuthChallenge('mfa-ticket', body.mfaTicket);

    if (!ticketData) {
      throw new FlareBaseError(400, 'Invalid or expired MFA ticket.', undefined, 'invalid-token');
    }
    if (ticketData.attempts >= ticketData.maxAttempts) {
      throw new FlareBaseError(429, 'Too many failed MFA attempts. Please try again later.', undefined, 'rate-limited');
    }

    if (!getMfaConfig(c.env)?.totp) {
      throw new FlareBaseError(400, 'TOTP MFA is not enabled.', undefined, 'mfa-disabled');
    }
    const { userId } = ticketData;
    if (!userId) throw new FlareBaseError(400, 'Invalid MFA ticket owner.', undefined, 'invalid-token');
    if (c.get('authRateLimitBypass') !== true && !counter.check(`mfa-verify:${userId}`, 10, 300)) {
      throw new FlareBaseError(429, 'Too many failed MFA attempts. Please try again later.', undefined, 'rate-limited');
    }
    const ip = getClientIP(c.env, c.req.raw);

    // Require an active verified TOTP factor
    const factor = await db.getMfaFactorByUser(userId, 'totp');
    if (!factor || !factor.verified) {
      throw new FlareBaseError(400, 'No verified TOTP factor found.', undefined, 'invalid-input');
    }

    // Disabled check
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'Account is disabled.', undefined, 'account-disabled');
    }

    // Find unused recovery codes for this user
    const codes = await db.listRecoveryCodes(userId);
    if (codes.length === 0) {
      throw new FlareBaseError(400, 'No recovery codes available.', undefined, 'invalid-input');
    }

    // Check each code (hash comparison)
    let matchedCodeId: string | null = null;
    for (const codeRow of codes) {
      const valid = await verifyRecoveryCode(body.recoveryCode, codeRow.codeHash as string);
      if (valid) {
        matchedCodeId = codeRow.id as string;
        break;
      }
    }

    if (!matchedCodeId) {
      await db.recordAuthChallengeFailure('mfa-ticket', body.mfaTicket);
      throw new FlareBaseError(401, 'Invalid recovery code.', undefined, 'invalid-recovery-code');
    }

    try {
      await db.completeMfaRecoveryChallenge({
        ticket: body.mfaTicket,
        userId,
        recoveryCodeId: matchedCodeId,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'MFA_RECOVERY_CHALLENGE_CONFLICT') {
        throw new FlareBaseError(401, 'MFA ticket or recovery code was already used.', undefined, 'invalid-recovery-code');
      }
      throw error;
    }

    // MFA passed — create session
    await db.cleanExpiredSessionsForUser(userId);
    const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

    // afterSignIn hook — non-blocking
    requireRequestBackground(c).waitUntil(
      executeAuthHook(c.env, requireRequestBackground(c), 'afterSignIn', authView.sanitizeUser(user), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
    );

    return sessionResponse(c, {
      user: authView.sanitizeUser(user),
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

  // POST /mfa/recovery-codes — regenerate recovery codes (authenticated)
  const mfaRecoveryCodesRegenerate = createRoute({
    operationId: 'authMfaRecoveryCodesRegenerate',
    method: 'post',
    path: '/mfa/recovery-codes',
    tags: ['client'],
    summary: 'Regenerate MFA recovery codes',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        password: z.string().optional(),
        code: z.string().optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required or verification failed', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaRecoveryCodesRegenerate, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const bodyText = await c.req.text();
    let body: { password?: string; code?: string };
    try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { throw new FlareBaseError(400, 'Invalid JSON.', undefined, 'invalid-json'); }
    await ensureAuthActionAllowed(c, 'mfaRecoveryCodesRegenerate', {
      userId,
      passwordProvided: !!body.password,
      codeProvided: !!body.code,
    });
    const db = getAuthDb(c);

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }
    const factor = await db.getMfaFactorByUser(userId, 'totp');
    if (!factor || !factor.verified) {
      throw new FlareBaseError(400, 'No verified TOTP factor found.', undefined, 'invalid-input');
    }

    if (body.password) {
      if (body.password.length > 256) {
        throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
      }
      if (!user.passwordHash) throw new FlareBaseError(400, 'This account has no password set.', undefined, 'invalid-input');
      const valid = await verifyPassword(body.password, user.passwordHash as string);
      if (!valid) throw new FlareBaseError(401, 'Invalid password.', undefined, 'invalid-password');
    } else if (body.code) {
      const secret = await decryptTotpFactorSecret(c.env, db, factor);
      const { valid, counter } = await verifyTOTPWithCounter(secret, body.code);
      if (!valid) throw new FlareBaseError(401, 'Invalid TOTP code.', undefined, 'invalid-totp');
      try {
        await db.consumeTotpReplayCounter({
          userId,
          replayScope: `totp:${userId}:${String(factor.id)}`,
          counter,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'TOTP_REPLAY_CONFLICT') {
          throw new FlareBaseError(401, 'This code was already used. Wait for the next code.', undefined, 'invalid-totp');
        }
        throw error;
      }
    } else {
      throw new FlareBaseError(400, 'Either password or TOTP code is required to regenerate recovery codes.', undefined, 'invalid-input');
    }

    const recoveryCodes = generateRecoveryCodes(8);
    const hashedCodes: { id: string; codeHash: string }[] = [];
    for (const code of recoveryCodes) {
      hashedCodes.push({ id: generateId(), codeHash: await hashRecoveryCode(code) });
    }
    await db.replaceRecoveryCodes(userId, hashedCodes);

    return c.json({ recoveryCodes });
  });

  // DELETE /mfa/totp — disable TOTP (authenticated)
  const mfaTotpDelete = createRoute({
    operationId: 'authMfaTotpDelete',
    method: 'delete',
    path: '/mfa/totp',
    tags: ['client'],
    summary: 'Disable TOTP factor',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        password: z.string().optional(),
        code: z.string().optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaTotpDelete, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const bodyText = await c.req.text();
    let body: { password?: string; code?: string } = {};
    try { body = JSON.parse(bodyText); } catch { /* empty body OK */ }
    await ensureAuthActionAllowed(c, 'mfaTotpDelete', {
      userId,
      passwordProvided: !!body.password,
      codeProvided: !!body.code,
    });
    const db = getAuthDb(c);

    // Verify identity: require either password or TOTP code
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    if (body.password) {
      if (body.password.length > 256) {
        throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
      }
      if (!user.passwordHash) throw new FlareBaseError(400, 'This account has no password set.', undefined, 'invalid-input');
      const valid = await verifyPassword(body.password, user.passwordHash as string);
      if (!valid) throw new FlareBaseError(401, 'Invalid password.', undefined, 'invalid-password');
    } else if (body.code) {
      const factor = await db.getMfaFactorByUser(userId, 'totp');
      if (!factor || !factor.verified) throw new FlareBaseError(400, 'No TOTP factor found.', undefined, 'invalid-input');
      const secret = await decryptTotpFactorSecret(c.env, db, factor);
      const { valid, counter } = await verifyTOTPWithCounter(secret, body.code);
      if (!valid) throw new FlareBaseError(401, 'Invalid TOTP code.', undefined, 'invalid-totp');
      try {
        await db.consumeTotpReplayCounter({
          userId,
          replayScope: `totp:${userId}:${String(factor.id)}`,
          counter,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'TOTP_REPLAY_CONFLICT') {
          throw new FlareBaseError(401, 'This code was already used. Wait for the next code.', undefined, 'invalid-totp');
        }
        throw error;
      }
    } else {
      throw new FlareBaseError(400, 'Either password or TOTP code is required to disable MFA.', undefined, 'invalid-input');
    }

    // Delete all MFA factors and recovery codes
    await db.disableMfa(userId);

    return c.json({ ok: true });
  });

  // GET /mfa/factors — list user's MFA factors (authenticated)
  const mfaFactors = createRoute({
    operationId: 'authMfaFactors',
    method: 'get',
    path: '/mfa/factors',
    tags: ['client'],
    summary: 'List MFA factors for authenticated user',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(mfaFactors, async (c) => {
    const userId = requireAuth(c.get('auth'));
    await ensureAuthActionAllowed(c, 'mfaFactors', { userId });
    const db = getAuthDb(c);

    const factors = await db.listMfaFactors(userId);

    return c.json({
      factors: factors.map((f) => ({
        id: f.id,
        type: f.type,
        verified: f.verified,
        createdAt: f.createdAt,
      })),
    });
  });

}
