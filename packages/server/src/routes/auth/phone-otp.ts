import { requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed, normalizePhone } from '../../lib/auth-helpers.js';
import type { AuthContext } from '../../middleware/auth.js';
import { counter } from '../../middleware/rate-limit.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { mayReturnAuthDebugSecret } from '../../lib/auth-debug.js';
import { hashOtpSecret } from '@flarebase/shared/auth-secrets';
import { signRefreshToken, parseDuration } from '../../lib/jwt.js';
import {
  getUserSecret,
  getRefreshTokenTTL,
  generateAccessToken,
  createSessionAndTokens,
} from '../../lib/auth-session-issuer.js';
import { generateId } from '../../lib/uuid.js';
import { createSmsProvider } from '../../lib/sms-provider.js';
import { encryptSecret } from '../../lib/totp.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  AuthSessionAuthorityUnavailableError,
  isAuthSessionActive,
} from '../../lib/auth-session-authority.js';
import {
  PHONE_LINK_COMPLETION_TTL_MS,
  PhoneLinkUpgradeCompletionPayload,
  derivePhoneLinkCompletionIds,
  executeAuthHook,
  generateOTP,
  getAppName,
  getAuthDb,
  getClientIP,
  getMfaConfig,
  getSmsConfig,
  healPhoneIndexFromCanonicalUser,
  issueMfaTicket,
  phoneLinkCompletionEncryptionKey,
  recoverPhoneLinkUpgrade,
  requireAuth,
  sendSmsWithHook,
  syncUserPublic,
  verifyPhoneCodeWithActiveSecrets,
} from './shared.js';

export function registerAuthPhoneOtpRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Phone/SMS OTP Routes ───

  function getPhoneAuthEnabled(env: Env): boolean {
    try {
      const config = parseConfig(env);
      return !!config?.auth?.phoneAuth;
    } catch {
      return false;
    }
  }

  // POST /signin/phone — send OTP SMS
  const signinPhone = createRoute({
    operationId: 'authSigninPhone',
    method: 'post',
    path: '/signin/phone',
    tags: ['client'],
    summary: 'Send OTP SMS to phone number',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        phone: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Phone auth not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signinPhone, async (c) => {
    if (!getPhoneAuthEnabled(c.env)) {
      throw new FlareBaseError(404, 'Phone authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const body = await c.req.json<{ phone: string }>();
    if (!body.phone) throw new FlareBaseError(400, 'Phone number is required.', undefined, 'invalid-input');
    const phone = normalizePhone(body.phone, 'invalid-phone');

    await ensureAuthActionAllowed(c, 'signInPhone', { phone });

    // Rate limit per phone: max 5 OTPs per hour
    if (c.get('authRateLimitBypass') !== true) {
      const phoneRateKey = `phone-rate:${phone}`;
      if (!counter.check(phoneRateKey, 5, 3600)) {
        throw new FlareBaseError(429, 'Too many OTP requests for this phone number. Try again later.', undefined, 'rate-limited');
      }
    }

    // Look up phone in D1
    let record = await getAuthDb(c).lookupPhone(phone);

    let devCode: string | undefined;

    const db = getAuthDb(c);
    if (!record) record = await healPhoneIndexFromCanonicalUser(db, phone);

    if (record) {
      // Existing user — send OTP directly
      const { userId } = record;
      const user = await db.getUserById(userId);
      if (!user) return c.json({ ok: true });

      const code = generateOTP();

      const codeHash = await hashOtpSecret(code, getUserSecret(c.env));

      await db.issueAuthChallenge({
        kind: 'phone-otp',
        lookupKey: phone,
        userId,
        subject: phone,
        secretHash: codeHash,
        ttlSeconds: 300,
        maxAttempts: 5,
      });

      // Send SMS
      const smsProvider = createSmsProvider(getSmsConfig(c.env), c.env);
      if (mayReturnAuthDebugSecret(c.env, c.req.raw, !smsProvider)) devCode = code;
      if (smsProvider) {
        const appName = getAppName(c.env);
        await sendSmsWithHook(
          c.env,
          requireRequestBackground(c),
          smsProvider,
          'phoneOtp',
          phone,
          `Your ${appName} verification code is: ${code}. Valid for 5 minutes.`,
        );
      }
    } else {
      // New user — auto-create
      const userId = generateId();
      let phoneReservationId: string | null = null;

      try {
        // beforeSignUp hook
        await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignUp', {
          id: userId, email: null, phone, displayName: null, avatarUrl: null,
        }, { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

        try {
          phoneReservationId = await db.registerPhonePending(phone, userId);
        } catch (err) {
          if (['PHONE_ALREADY_REGISTERED', 'PHONE_RESERVATION_CONFLICT'].includes((err as Error).message)) {
            return c.json({ ok: true });
          }
          throw new FlareBaseError(500, 'Phone OTP request failed.', undefined, 'internal-error');
        }

        // Create user with phone in D1; verified stays false until OTP verification.
        await db.createUser({
          userId,
          email: null,
          passwordHash: '',
          role: 'user',
          verified: false,
        });
        await db.updateUser(userId, { phone, phoneVerified: false });

        const code = generateOTP();

        const codeHash = await hashOtpSecret(code, getUserSecret(c.env));

        await db.issueAuthChallenge({
          kind: 'phone-otp',
          lookupKey: phone,
          userId,
          subject: phone,
          secretHash: codeHash,
          ttlSeconds: 300,
          maxAttempts: 5,
        });

        // Send SMS
        const smsProvider = createSmsProvider(getSmsConfig(c.env), c.env);
        if (mayReturnAuthDebugSecret(c.env, c.req.raw, !smsProvider)) devCode = code;
        if (smsProvider) {
          const appName = getAppName(c.env);
          await sendSmsWithHook(
            c.env,
            requireRequestBackground(c),
            smsProvider,
            'phoneOtp',
            phone,
            `Your ${appName} verification code is: ${code}. Valid for 5 minutes.`,
          );
        }

        await db.confirmPhone(phone, userId, phoneReservationId!);

        const createdUser = await db.getUserById(userId);
        if (createdUser) {
          syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(createdUser));
          requireRequestBackground(c).waitUntil(
            executeAuthHook(c.env, requireRequestBackground(c), 'afterSignUp', authView.sanitizeUser(createdUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
          );
        }
      } catch (err) {
        if (phoneReservationId) {
          await db.deleteProvisionalUser(userId).catch(() => {});
        }
        if (err instanceof FlareBaseError) throw err;
        return c.json({ ok: true });
      }
    }

    return c.json(devCode ? { ok: true, code: devCode } : { ok: true });
  });

  // POST /verify-phone — verify OTP → create session
  const verifyPhone = createRoute({
    operationId: 'authVerifyPhone',
    method: 'post',
    path: '/verify-phone',
    tags: ['client'],
    summary: 'Verify phone OTP and create session',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        phone: z.string(),
        code: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired OTP', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid OTP code', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Phone auth not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many attempts', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(verifyPhone, async (c) => {
    if (!getPhoneAuthEnabled(c.env)) {
      throw new FlareBaseError(404, 'Phone authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const body = await c.req.json<{ phone: string; code: string }>();
    if (!body.phone || !body.code) {
      throw new FlareBaseError(400, 'Phone number and OTP code are required.', undefined, 'invalid-input');
    }
    const phone = normalizePhone(body.phone, 'invalid-phone');

    await ensureAuthActionAllowed(c, 'verifyPhoneOtp', {
      phone,
      code: body.code,
    });

    const db = getAuthDb(c);
    const otpData = await db.getAuthChallenge('phone-otp', phone);

    if (!otpData) {
      throw new FlareBaseError(400, 'Invalid or expired OTP. Please request a new code.', undefined, 'invalid-token');
    }
    if (otpData.attempts >= otpData.maxAttempts) {
      throw new FlareBaseError(429, 'Too many failed OTP attempts. Please request a new code.', undefined, 'rate-limited');
    }

    const submittedCode = body.code.trim();
    const otpMatches = !!otpData.secretHash
      && await verifyPhoneCodeWithActiveSecrets(c.env, submittedCode, otpData.secretHash);
    if (!otpMatches) {
      const failure = await db.recordAuthChallengeFailure('phone-otp', phone);
      if (!failure || failure.attempts >= failure.maxAttempts) {
        throw new FlareBaseError(429, 'Too many failed OTP attempts. Please request a new code.', undefined, 'rate-limited');
      }
      throw new FlareBaseError(401, 'Invalid OTP code.', undefined, 'invalid-otp');
    }

    const consumedOtp = await db.consumeAuthChallenge('phone-otp', phone);
    if (!consumedOtp) {
      throw new FlareBaseError(400, 'OTP was already used or expired.', undefined, 'invalid-token');
    }

    const userId = consumedOtp.userId;
    if (!userId) throw new FlareBaseError(400, 'Invalid OTP owner.', undefined, 'invalid-token');
    const ip = getClientIP(c.env, c.req.raw);

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');

    // Disabled user check
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    // Mark phone & account as verified if not already
    if (user.phoneVerified !== 1 || !Number(user.verified)) {
      await db.updateUser(userId, { phoneVerified: true, verified: true });
    }

    // beforeSignIn hook
    await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignIn', authView.sanitizeUser(user), { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

    // MFA Check
    const mfaConfig = getMfaConfig(c.env);
    if (mfaConfig?.totp) {
      const factors = await db.listVerifiedMfaFactors(userId);
      if (factors.length > 0) {
        const mfaTicket = await issueMfaTicket(db, userId);
        return c.json({
          mfaRequired: true,
          mfaTicket,
          factors: factors.map((f: Record<string, unknown>) => ({ id: f.id, type: f.type })),
        });
      }
    }

    // Create session
    const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

    // Re-fetch user after phoneVerified update
    const updatedUser = await db.getUserById(userId) || user;

    // afterSignIn hook — non-blocking
    requireRequestBackground(c).waitUntil(
      executeAuthHook(c.env, requireRequestBackground(c), 'afterSignIn', authView.sanitizeUser(updatedUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
    );

    return sessionResponse(c, {
      user: authView.sanitizeUser(updatedUser),
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

  // POST /link/phone — link phone to existing account (authenticated)
  const linkPhone = createRoute({
    operationId: 'authLinkPhone',
    method: 'post',
    path: '/link/phone',
    tags: ['client'],
    summary: 'Link phone number to existing account',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        phone: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Phone auth not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Phone already registered', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(linkPhone, async (c) => {
    if (!getPhoneAuthEnabled(c.env)) {
      throw new FlareBaseError(404, 'Phone authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const userId = requireAuth(c.get('auth'));
    const body = await c.req.json<{ phone: string }>();
    if (!body.phone) throw new FlareBaseError(400, 'Phone number is required.', undefined, 'invalid-input');
    const phone = normalizePhone(body.phone, 'invalid-phone');
    await ensureAuthActionAllowed(c, 'linkPhone', { phone, userId });
    const db = getAuthDb(c);

    // Rate limit per phone
    if (c.get('authRateLimitBypass') !== true) {
      const phoneRateKey = `phone-rate:${phone}`;
      if (!counter.check(phoneRateKey, 5, 3600)) {
        throw new FlareBaseError(429, 'Too many OTP requests. Try again later.', undefined, 'rate-limited');
      }
    }

    // Check if phone is already registered
    const existing = await db.lookupPhone(phone);
    if (existing) {
      throw new FlareBaseError(409, 'Phone number is already registered to another account.', undefined, 'phone-already-exists');
    }

    // Check if user already has a phone
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (user.phone) {
      throw new FlareBaseError(409, 'User already has a phone number linked.', undefined, 'already-exists');
    }

    const code = generateOTP();

    const codeHash = await hashOtpSecret(code, getUserSecret(c.env));

    await db.issueAuthChallenge({
      kind: 'phone-link-otp',
      lookupKey: phone,
      userId,
      subject: phone,
      secretHash: codeHash,
      ttlSeconds: 300,
      maxAttempts: 5,
    });

    // Send SMS
    const smsProvider = createSmsProvider(getSmsConfig(c.env), c.env);
    if (smsProvider) {
      const appName = getAppName(c.env);
      await sendSmsWithHook(
        c.env,
        requireRequestBackground(c),
        smsProvider,
        'phoneLink',
        phone,
        `Your ${appName} phone linking code is: ${code}. Valid for 5 minutes.`,
      );
    }
    return c.json(mayReturnAuthDebugSecret(c.env, c.req.raw, !smsProvider) ? { ok: true, code } : { ok: true });
  });

  // POST /verify-link-phone — verify OTP and link phone to account (authenticated)
  const verifyLinkPhoneResponseSchema = z.union([
    z.object({ ok: z.literal(true) }).strict().openapi({
      description: 'A permanent account linked the phone without replacing its session.',
    }),
    z.object({
      ok: z.literal(true).optional(),
      user: z.record(z.string(), z.unknown()),
      accessToken: z.string(),
      refreshToken: z.string().optional().openapi({
        description: 'Present for body-token transport; omitted when an HttpOnly cookie carries it.',
      }),
      sessionId: z.string(),
      sessionTransport: z.literal('cookie').optional(),
    }).passthrough().openapi({
      description: 'Replacement authentication session returned by an anonymous phone upgrade.',
    }),
  ]).openapi({
    description: 'Permanent link acknowledgement or anonymous-upgrade authentication result.',
  });

  const verifyLinkPhone = createRoute({
    operationId: 'authVerifyLinkPhone',
    method: 'post',
    path: '/verify-link-phone',
    tags: ['client'],
    summary: 'Verify OTP and link phone to account',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        phone: z.string(),
        code: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: {
        description: 'Permanent link acknowledgement or anonymous-upgrade authentication result',
        content: { 'application/json': { schema: verifyLinkPhoneResponseSchema } },
      },
      400: { description: 'Invalid or expired OTP', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid OTP code', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'OTP not issued for this user', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Phone auth not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Phone already registered', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many attempts', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(verifyLinkPhone, async (c) => {
    if (!getPhoneAuthEnabled(c.env)) {
      throw new FlareBaseError(404, 'Phone authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const auth = c.get('auth') as AuthContext | null;
    const userId = requireAuth(auth);
    const body = await c.req.json<{ phone: string; code: string }>();
    if (!body.phone || !body.code) {
      throw new FlareBaseError(400, 'Phone number and OTP code are required.', undefined, 'invalid-input');
    }
    const phone = normalizePhone(body.phone, 'invalid-phone');
    const submittedCode = body.code.trim();
    const db = getAuthDb(c);

    // A successful anonymous upgrade revokes the initiating sid in the same
    // commit. Check the bounded encrypted checkpoint before requiring that old
    // sid to remain active so a lost HTTP response can be recovered exactly.
    const completed = await recoverPhoneLinkUpgrade(c.env, db, userId, phone, submittedCode);
    if (completed) {
      return sessionResponse(c, {
        ok: true,
        user: authView.sanitizeUser(completed.user),
        accessToken: completed.accessToken,
        refreshToken: completed.refreshToken,
        sessionId: completed.sessionId,
      });
    }

    if (!auth?.sessionId) {
      throw new FlareBaseError(401, 'An active session is required.', undefined, 'invalid-session');
    }
    try {
      if (!await isAuthSessionActive(
        c.env as unknown as Record<string, unknown>,
        userId,
        auth.sessionId,
      )) {
        throw new FlareBaseError(401, 'Session was revoked or expired.', undefined, 'invalid-session');
      }
    } catch (error) {
      if (error instanceof FlareBaseError) throw error;
      if (error instanceof AuthSessionAuthorityUnavailableError) {
        throw new FlareBaseError(
          503,
          'Authentication session validation is temporarily unavailable.',
          undefined,
          'auth-authority-unavailable',
        );
      }
      throw error;
    }

    await ensureAuthActionAllowed(c, 'verifyLinkPhone', { phone, code: body.code, userId });
    const currentUser = await db.getUserById(userId);
    if (!currentUser) {
      throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    }

    const otpData = await db.getAuthChallenge('phone-link-otp', phone);

    if (!otpData) {
      // Close the read/commit race with another concurrent completion.
      const racedCompletion = await recoverPhoneLinkUpgrade(c.env, db, userId, phone, submittedCode);
      if (racedCompletion) {
        return sessionResponse(c, {
          ok: true,
          user: authView.sanitizeUser(racedCompletion.user),
          accessToken: racedCompletion.accessToken,
          refreshToken: racedCompletion.refreshToken,
          sessionId: racedCompletion.sessionId,
        });
      }
      throw new FlareBaseError(400, 'Invalid or expired OTP. Please request a new code.', undefined, 'invalid-token');
    }

    if (otpData.userId !== userId) {
      throw new FlareBaseError(403, 'OTP was not issued for this user.', undefined, 'action-not-allowed');
    }
    if (otpData.attempts >= otpData.maxAttempts) {
      throw new FlareBaseError(429, 'Too many failed OTP attempts. Please request a new code.', undefined, 'rate-limited');
    }

    const otpMatches = !!otpData.secretHash
      && await verifyPhoneCodeWithActiveSecrets(c.env, submittedCode, otpData.secretHash);
    if (!otpMatches) {
      const failure = await db.recordAuthChallengeFailure('phone-link-otp', phone);
      if (!failure || failure.attempts >= failure.maxAttempts) {
        throw new FlareBaseError(429, 'Too many failed OTP attempts. Please request a new code.', undefined, 'rate-limited');
      }
      throw new FlareBaseError(401, 'Invalid OTP code.', undefined, 'invalid-otp');
    }

    const upgradesAnonymousUser = Number(currentUser.isAnonymous) === 1;
    if (upgradesAnonymousUser) {
      const { sessionId, reservationId } = await derivePhoneLinkCompletionIds(userId, otpData.key);
      try {
        await db.registerPhonePending(phone, userId, reservationId);
      } catch (error) {
        const racedCompletion = await recoverPhoneLinkUpgrade(c.env, db, userId, phone, submittedCode);
        if (racedCompletion) {
          return sessionResponse(c, {
            ok: true,
            user: authView.sanitizeUser(racedCompletion.user),
            accessToken: racedCompletion.accessToken,
            refreshToken: racedCompletion.refreshToken,
            sessionId: racedCompletion.sessionId,
          });
        }
        if (['PHONE_ALREADY_REGISTERED', 'PHONE_RESERVATION_CONFLICT'].includes((error as Error).message)) {
          throw new FlareBaseError(409, 'Phone number is already registered.', undefined, 'phone-already-exists');
        }
        throw new FlareBaseError(500, 'Phone linking failed.', undefined, 'internal-error');
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const refreshToken = await signRefreshToken(
        { sub: userId, type: 'refresh', jti: sessionId },
        getUserSecret(c.env),
        getRefreshTokenTTL(c.env),
      );
      const replacementAccessToken = await generateAccessToken(
        c.env,
        {
          ...currentUser,
          phone,
          phoneVerified: 1,
          isAnonymous: 0,
        },
        undefined,
        sessionId,
      );
      const refreshTTLSeconds = parseDuration(getRefreshTokenTTL(c.env));
      const sessionExpiresAt = new Date(now.getTime() + refreshTTLSeconds * 1000).toISOString();
      const completionExpiresAt = new Date(now.getTime() + PHONE_LINK_COMPLETION_TTL_MS).toISOString();
      const encryptedCompletion = await encryptSecret(
        JSON.stringify({
          version: 1,
          userId,
          phone,
          sessionId,
          accessToken: replacementAccessToken,
          refreshToken,
        } satisfies PhoneLinkUpgradeCompletionPayload),
        phoneLinkCompletionEncryptionKey(getUserSecret(c.env)),
      );

      try {
        await db.finalizeAnonymousPhoneUpgrade({
          userId,
          expectedAuthRevision: Number(currentUser.authRevision ?? 0),
          phone,
          previousPhone: typeof currentUser.phone === 'string' ? currentUser.phone : null,
          reservationId,
          challengeKey: otpData.key,
          challengeSecretHash: otpData.secretHash as string,
          encryptedCompletion,
          completionExpiresAt,
          replacementSession: {
            id: sessionId,
            userId,
            refreshToken,
            expiresAt: sessionExpiresAt,
            metadata: JSON.stringify({
              ip: getClientIP(c.env, c.req.raw),
              userAgent: c.req.header('user-agent') || 'phone-link',
              lastActiveAt: nowIso,
            }),
          },
        });
      } catch (error) {
        // This also recovers an unknown commit outcome: the DB transaction may
        // have committed even if its response was lost to this worker.
        const racedCompletion = await recoverPhoneLinkUpgrade(c.env, db, userId, phone, submittedCode);
        if (racedCompletion) {
          return sessionResponse(c, {
            ok: true,
            user: authView.sanitizeUser(racedCompletion.user),
            accessToken: racedCompletion.accessToken,
            refreshToken: racedCompletion.refreshToken,
            sessionId: racedCompletion.sessionId,
          });
        }
        await db.deletePhonePending(phone, userId, reservationId).catch(() => {});
        if (error instanceof Error && error.message === 'PHONE_UPGRADE_COMPLETION_CONFLICT') {
          throw new FlareBaseError(409, 'Account changed while linking the phone. Request a new code.', undefined, 'auth-state-changed');
        }
        throw error;
      }

      const recovered = await recoverPhoneLinkUpgrade(c.env, db, userId, phone, submittedCode);
      if (!recovered) {
        throw new FlareBaseError(500, 'Phone linking completed but its session checkpoint is missing.', undefined, 'internal-error');
      }
      return sessionResponse(c, {
        ok: true,
        user: authView.sanitizeUser(recovered.user),
        accessToken: recovered.accessToken,
        refreshToken: recovered.refreshToken,
        sessionId: recovered.sessionId,
      });
    }

    // Permanent-user phone linking preserves the existing response contract and
    // does not rotate or replace the caller's active session.
    const consumedOtp = await db.consumeAuthChallenge('phone-link-otp', phone);
    if (!consumedOtp || consumedOtp.userId !== userId) {
      throw new FlareBaseError(400, 'OTP was already used or expired.', undefined, 'invalid-token');
    }

    let phoneReservationId: string;
    try {
      phoneReservationId = await db.registerPhonePending(phone, userId);
    } catch (error) {
      if (['PHONE_ALREADY_REGISTERED', 'PHONE_RESERVATION_CONFLICT'].includes((error as Error).message)) {
        throw new FlareBaseError(409, 'Phone number is already registered.', undefined, 'phone-already-exists');
      }
      throw new FlareBaseError(500, 'Phone linking failed.', undefined, 'internal-error');
    }

    try {
      await db.finalizePhoneIdentity({
        userId,
        expectedAuthRevision: Number(currentUser.authRevision ?? 0),
        value: phone,
        reservationId: phoneReservationId,
        updates: { phone, phoneVerified: true, isAnonymous: false },
        previousValue: typeof currentUser.phone === 'string' ? currentUser.phone : null,
        deleteAnonymousIndex: true,
        revokeSessionsOnUpgrade: false,
      });
    } catch (error) {
      await db.deletePhonePending(phone, userId, phoneReservationId).catch(() => {});
      if (error instanceof Error && error.message === 'PHONE_FINALIZATION_CONFLICT') {
        throw new FlareBaseError(409, 'Account changed while linking the phone. Request a new code.', undefined, 'auth-state-changed');
      }
      throw error;
    }

    return c.json({ ok: true });
  });

}
