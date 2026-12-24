import { getEmailSender, requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { counter } from '../../middleware/rate-limit.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { mayReturnAuthDebugSecret } from '../../lib/auth-debug.js';
import { hashOtpSecret } from '@flarebase/shared/auth-secrets';
import { getUserSecret, createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { generateId } from '../../lib/uuid.js';
import { renderEmailOtp } from '../../lib/email-templates.js';
import { getDefaultSubject } from '../../lib/email-translations.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  executeAuthHook,
  generateOTP,
  getAppName,
  getAuthDb,
  getClientIP,
  getEmailConfig,
  getEmailTemplates,
  getMfaConfig,
  healEmailIndexFromCanonicalUser,
  issueMfaTicket,
  parseAcceptLanguage,
  resolveEmailLocale,
  resolveLocalizedString,
  resolveSubject,
  sendMailWithHook,
  syncUserPublic,
  verifyEmailOtpWithActiveSecrets,
} from './shared.js';

export function registerAuthEmailOtpRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Email OTP Routes ───

  function getEmailOtpEnabled(env: Env): boolean {
    try {
      const config = parseConfig(env);
      return !!config?.auth?.emailOtp?.enabled;
    } catch {
      return false;
    }
  }

  // POST /signin/email-otp — send OTP code to email
  const signinEmailOtp = createRoute({
    operationId: 'authSigninEmailOtp',
    method: 'post',
    path: '/signin/email-otp',
    tags: ['client'],
    summary: 'Send OTP code to email',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Email OTP not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signinEmailOtp, async (c) => {
    if (!getEmailOtpEnabled(c.env)) {
      throw new FlareBaseError(404, 'Email OTP authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const body = await c.req.json<{ email: string }>();
    if (!body.email) throw new FlareBaseError(400, 'Email is required.', undefined, 'invalid-input');
    const email = body.email.trim().toLowerCase();

    // Basic email validation
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    }

    await ensureAuthActionAllowed(c, 'signInEmailOtp', { email });

    // Rate limit per email: max 5 OTPs per hour
    if (c.get('authRateLimitBypass') !== true) {
      const emailRateKey = `email-otp-rate:${email}`;
      if (!counter.check(emailRateKey, 5, 3600)) {
        throw new FlareBaseError(429, 'Too many OTP requests for this email. Try again later.', undefined, 'rate-limited');
      }
    }

    // Look up email in D1
    let record = await getAuthDb(c).lookupEmail(email);

    let devCode: string | undefined;

    const db = getAuthDb(c);
    if (!record) record = await healEmailIndexFromCanonicalUser(db, email);

    if (record) {
      // Existing user — send OTP directly
      const { userId } = record;
      const user = await db.getUserById(userId);
      if (!user) return c.json({ ok: true });

      const code = generateOTP();
      const codeHash = await hashOtpSecret(code, getUserSecret(c.env));

      await db.issueAuthChallenge({
        kind: 'email-otp',
        lookupKey: email,
        userId,
        subject: email,
        secretHash: codeHash,
        ttlSeconds: 300,
        maxAttempts: 5,
      });

      // Send email
      const emailProvider = getEmailSender(getEmailConfig(c.env), c.env);
      if (mayReturnAuthDebugSecret(c.env, c.req.raw, !emailProvider)) devCode = code;
      if (emailProvider) {
        const appName = getAppName(c.env);
        const locale = resolveEmailLocale(c.env, user.locale as string | null, parseAcceptLanguage(c.req.header('accept-language')));
        const html = renderEmailOtp({ appName, code, expiresInMinutes: 5 }, resolveLocalizedString(getEmailTemplates(c.env)?.emailOtp, locale), locale);
        const defaultSubject = getDefaultSubject(locale, 'emailOtp').replace(/\{\{appName\}\}/g, appName);
        await sendMailWithHook(
          c.env, requireRequestBackground(c), emailProvider, 'emailOtp', email,
          resolveSubject(c.env, 'emailOtp', defaultSubject, locale), html, locale,
        );
      }
    } else {
      // New user — auto-create if enabled
      const config = parseConfig(c.env);
      const autoCreate = config?.auth?.emailOtp?.autoCreate !== false;
      if (!autoCreate) {
        return c.json({ ok: true });
      }

      const userId = generateId();
      const otpReqLocale = parseAcceptLanguage(c.req.header('accept-language'));
      let emailReservationId: string | null = null;

      try {
        // beforeSignUp hook
        await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignUp', {
          id: userId, email, displayName: null, avatarUrl: null,
        }, { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

        try {
          emailReservationId = await db.registerEmailPending(email, userId);
        } catch (err) {
          if (['EMAIL_ALREADY_REGISTERED', 'EMAIL_RESERVATION_CONFLICT'].includes((err as Error).message)) {
            return c.json({ ok: true });
          }
          throw new FlareBaseError(500, 'Email OTP request failed.', undefined, 'internal-error');
        }

        // Create user with email; verified remains false until OTP is verified.
        await db.createUser({
          userId,
          email,
          passwordHash: '',
          role: 'user',
          verified: false,
          locale: otpReqLocale ?? 'en',
        });

        const code = generateOTP();
        const codeHash = await hashOtpSecret(code, getUserSecret(c.env));

        await db.issueAuthChallenge({
          kind: 'email-otp',
          lookupKey: email,
          userId,
          subject: email,
          secretHash: codeHash,
          ttlSeconds: 300,
          maxAttempts: 5,
        });

        // Send email
        const emailProvider = getEmailSender(getEmailConfig(c.env), c.env);
        if (mayReturnAuthDebugSecret(c.env, c.req.raw, !emailProvider)) devCode = code;
        if (emailProvider) {
          const appName = getAppName(c.env);
          const locale = resolveEmailLocale(c.env, otpReqLocale);
          const html = renderEmailOtp({ appName, code, expiresInMinutes: 5 }, resolveLocalizedString(getEmailTemplates(c.env)?.emailOtp, locale), locale);
          const defaultSubject = getDefaultSubject(locale, 'emailOtp').replace(/\{\{appName\}\}/g, appName);
          await sendMailWithHook(
            c.env, requireRequestBackground(c), emailProvider, 'emailOtp', email,
            resolveSubject(c.env, 'emailOtp', defaultSubject, locale), html, locale,
          );
        }

        await db.confirmEmail(email, userId, emailReservationId!);

        const createdUser = await db.getUserById(userId);
        if (createdUser) {
          syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(createdUser));
          requireRequestBackground(c).waitUntil(
            executeAuthHook(c.env, requireRequestBackground(c), 'afterSignUp', authView.sanitizeUser(createdUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
          );
        }
      } catch (err) {
        if (emailReservationId) {
          await db.deleteProvisionalUser(userId).catch(() => {});
        }
        if (err instanceof FlareBaseError) throw err;
        return c.json({ ok: true });
      }
    }

    return c.json(devCode ? { ok: true, code: devCode } : { ok: true });
  });

  // POST /verify-email-otp — verify OTP → create session
  const verifyEmailOtp = createRoute({
    operationId: 'authVerifyEmailOtp',
    method: 'post',
    path: '/verify-email-otp',
    tags: ['client'],
    summary: 'Verify email OTP and create session',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
        code: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired OTP', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid OTP code', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Email OTP not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many attempts', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(verifyEmailOtp, async (c) => {
    if (!getEmailOtpEnabled(c.env)) {
      throw new FlareBaseError(404, 'Email OTP authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const body = await c.req.json<{ email: string; code: string }>();
    if (!body.email || !body.code) {
      throw new FlareBaseError(400, 'Email and OTP code are required.', undefined, 'invalid-input');
    }
    const email = body.email.trim().toLowerCase();

    await ensureAuthActionAllowed(c, 'verifyEmailOtp', {
      email,
      code: body.code,
    });

    const db = getAuthDb(c);
    const otpData = await db.getAuthChallenge('email-otp', email);

    if (!otpData) {
      throw new FlareBaseError(400, 'Invalid or expired OTP. Please request a new code.', undefined, 'invalid-token');
    }
    if (otpData.attempts >= otpData.maxAttempts) {
      throw new FlareBaseError(429, 'Too many failed OTP attempts. Please request a new code.', undefined, 'rate-limited');
    }

    const submittedCode = body.code.trim();
    const otpMatches = !!otpData.secretHash
      && await verifyEmailOtpWithActiveSecrets(c.env, submittedCode, otpData.secretHash);
    if (!otpMatches) {
      const failure = await db.recordAuthChallengeFailure('email-otp', email);
      if (!failure || failure.attempts >= failure.maxAttempts) {
        throw new FlareBaseError(429, 'Too many failed OTP attempts. Please request a new code.', undefined, 'rate-limited');
      }
      throw new FlareBaseError(401, 'Invalid OTP code.', undefined, 'invalid-otp');
    }

    const consumedOtp = await db.consumeAuthChallenge('email-otp', email);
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

    // Mark email as verified if not already, clearing any unverified pre-planted password
    let effectiveUser = user;
    if (!Number(user.verified)) {
      await db.updateUser(userId, {
        verified: true,
        ...(user.passwordHash ? { passwordHash: null } : {}),
      });
      effectiveUser = (await db.getUserById(userId)) || { ...user, verified: 1, ...(user.passwordHash ? { passwordHash: null } : {}) };
    }

    // beforeSignIn hook
    await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignIn', authView.sanitizeUser(effectiveUser), { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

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

    // afterSignIn hook — non-blocking
    requireRequestBackground(c).waitUntil(
      executeAuthHook(c.env, requireRequestBackground(c), 'afterSignIn', authView.sanitizeUser(effectiveUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
    );

    return sessionResponse(c, {
      user: authView.sanitizeUser(effectiveUser),
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

}
