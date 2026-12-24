import type { WorkerBackground } from '../../lib/cloudflare/runtime-types.js';
import {
  getInternalKv,
  getEmailSender,
  getRateLimitCeiling,
  getRequestBackground,
  requireRequestBackground,
} from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { counter, getLimit } from '../../middleware/rate-limit.js';
import { parseConfig } from '../../lib/runtime-config.js';
import {
  buildEmailActionUrl,
  parseClientRedirectInput,
} from '../../lib/auth-redirect.js';
import { completePrivatePasswordResetRequest } from '../../lib/password-reset-privacy.js';
import { mayReturnAuthDebugSecret } from '../../lib/auth-debug.js';
import { hashAuthSecret } from '@flarebase/shared/auth-secrets';
import { createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { hashPassword } from '../../lib/password.js';
import { validatePassword } from '../../lib/password-policy.js';
import { renderVerifyEmail, renderPasswordReset } from '../../lib/email-templates.js';
import { getDefaultSubject } from '../../lib/email-translations.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { invalidatePublicUserCache } from '../../lib/public-user-profile.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import { upsertExternalIdentity } from '../../lib/auth-external-identity.js';
import {
  WECHAT_MINIPROGRAM_PROVIDER_ID,
  exchangeWeChatMiniProgramCode,
  resolveWeChatMiniProgramConfig,
} from '../../lib/wechat-miniprogram.js';
import {
  executeAuthHook,
  getAppName,
  getAuthDb,
  getClientIP,
  getEmailConfig,
  getEmailTemplates,
  getMfaConfig,
  getPasswordPolicyConfig,
  issueMfaTicket,
  parseAcceptLanguage,
  requireAuth,
  resolveEmailLocale,
  resolveLocalizedString,
  resolveSubject,
  sendMailWithHook,
} from './shared.js';

export function registerAuthVerificationWechatRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Email Verification & Password Reset (M14,) ───

  const requestEmailVerification = createRoute({
    operationId: 'authRequestEmailVerification',
    method: 'post',
    path: '/request-email-verification',
    tags: ['client'],
    summary: 'Send a verification email to the current authenticated user',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        redirectUrl: z.string().optional(),
        state: z.string().optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Verification email is not available', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(requestEmailVerification, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const body = await c.req.json<{
      redirectUrl?: string;
      state?: string;
    }>().catch(() => ({}));
    const redirect = parseClientRedirectInput(c.env, body, c.req.raw);
    await ensureAuthActionAllowed(c, 'verifyEmail', { userId });

    const db = getAuthDb(c);
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (!user.email) throw new FlareBaseError(400, 'Current user has no email address.', undefined, 'invalid-input');
    if (Number(user.isAnonymous) === 1) throw new FlareBaseError(403, 'Anonymous users cannot request verification email.', undefined, 'anonymous-not-allowed');
    if (authView.isUserDisabled(user)) throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');

    if (c.get('authRateLimitBypass') !== true) {
      const rateKey = `verify-email-rate:${userId}`;
      if (!counter.check(rateKey, 3, 3600)) {
        throw new FlareBaseError(429, 'Too many verification email requests. Try again later.', undefined, 'rate-limited');
      }
    }

    const token = crypto.randomUUID();
    const expiresInHours = 24;
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString();
    await db.replaceEmailToken({
      token,
      userId,
      type: 'verify',
      expiresAt,
    });

    const emailConfig = getEmailConfig(c.env);
    const fallbackVerifyUrl = emailConfig?.verifyUrl
      ? emailConfig.verifyUrl.replace('{token}', token)
      : `#verify-email?token=${token}`;
    const verifyUrl = buildEmailActionUrl({
      redirectUrl: redirect.redirectUrl,
      fallbackUrl: fallbackVerifyUrl,
      token,
      type: 'verify',
      state: redirect.state,
    });

    const provider = getEmailSender(getEmailConfig(c.env), c.env);
    if (!provider) {
      if (mayReturnAuthDebugSecret(c.env, c.req.raw, true)) {
        return c.json({ ok: true, message: 'Email provider not configured.', token, actionUrl: verifyUrl });
      }
      return c.json({ ok: true, message: 'Email provider not configured.' });
    }

    const locale = resolveEmailLocale(c.env, user.locale as string | null, parseAcceptLanguage(c.req.header('accept-language')));
    const html = renderVerifyEmail({
      appName: getAppName(c.env),
      verifyUrl,
      token,
      expiresInHours,
    }, resolveLocalizedString(getEmailTemplates(c.env)?.verification, locale), locale);

    const defaultSubject = getDefaultSubject(locale, 'verification').replace(/\{\{appName\}\}/g, getAppName(c.env));
    const result = await sendMailWithHook(
      c.env, requireRequestBackground(c), provider, 'verification', user.email as string,
      resolveSubject(c.env, 'verification', defaultSubject, locale), html, locale,
    );

    return c.json(mayReturnAuthDebugSecret(c.env, c.req.raw)
      ? { ok: result.success, messageId: result.messageId, token, actionUrl: verifyUrl }
      : { ok: result.success, messageId: result.messageId });
  });

  // POST /verify-email — KV token→shardId lookup → direct Shard call
  const verifyEmail = createRoute({
    operationId: 'authVerifyEmail',
    method: 'post',
    path: '/verify-email',
    tags: ['client'],
    summary: 'Verify email address with token',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        token: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired token', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(verifyEmail, async (c) => {
    const body = await c.req.json<{ token: string }>();
    if (!body.token) throw new FlareBaseError(400, 'Verification token is required.', undefined, 'invalid-input');

    await ensureAuthActionAllowed(c, 'verifyEmail', body as unknown as Record<string, unknown>);

    const db = getAuthDb(c);

    const row = await db.consumeEmailToken(body.token, 'verify');
    if (!row) throw new FlareBaseError(400, 'Invalid or expired verification token.', undefined, 'invalid-token');

    const userId = row.userId as string;

    await db.updateUser(userId, { verified: 1 });

    // onEmailVerified hook -- non-blocking
    const verifiedUser = await db.getUserById(userId);
    if (verifiedUser) {
      requireRequestBackground(c).waitUntil(
        executeAuthHook(c.env, requireRequestBackground(c), 'onEmailVerified', authView.sanitizeUser(verifiedUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
      );
    }

    return c.json({ ok: true, message: 'Email verified' });
  });

  // POST /request-password-reset — D1 email lookup → Shard
  const requestPasswordReset = createRoute({
    operationId: 'authRequestPasswordReset',
    method: 'post',
    path: '/request-password-reset',
    tags: ['client'],
    summary: 'Request password reset email',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(requestPasswordReset, async (c) => {
    const body = await c.req.json<{
      email: string;
      redirectUrl?: string;
      state?: string;
    }>();
    if (!body.email) throw new FlareBaseError(400, 'Email is required.', undefined, 'invalid-input');
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    }
    const redirect = parseClientRedirectInput(c.env, body, c.req.raw);

    await ensureAuthActionAllowed(c, 'requestPasswordReset', body as unknown as Record<string, unknown>);

    if (c.get('authRateLimitBypass') !== true) {
      const emailRateKey = `password-reset-rate:${body.email}`;
      if (!counter.check(emailRateKey, 5, 3600)) {
        throw new FlareBaseError(429, 'Too many password reset requests for this email. Try again later.', undefined, 'rate-limited');
      }
    }

    const db = getAuthDb(c);

    const token = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000); // 1h
    const performPasswordResetWork = async (): Promise<{
      token: string;
      actionUrl: string;
      providerConfigured: boolean;
      result?: { success: boolean; messageId?: string };
    } | null> => {
      // Everything that depends on account existence stays beyond the public
      // response boundary. The absent branch still performs the same token hash
      // used by persistence, without writing a fake user or producing a log.
      const record = await db.lookupEmail(body.email);
      if (!record) {
        await hashAuthSecret(token);
        return null;
      }

      const { userId } = record;
      const user = await db.getUserById(userId);
      if (!user || !user.email) {
        await hashAuthSecret(token);
        return null;
      }

      // Persistence must complete before any provider or hook receives the raw
      // token, so a delivered link is never observable before it is usable.
      await db.replaceEmailToken({
        token,
        userId,
        type: 'password-reset',
        expiresAt: expiresAt.toISOString(),
      });

      const emailConfig = getEmailConfig(c.env);
      const fallbackResetUrl = emailConfig?.resetUrl
        ? emailConfig.resetUrl.replace('{token}', token)
        : `#reset-password?token=${token}`;
      const resetUrl = buildEmailActionUrl({
        redirectUrl: redirect.redirectUrl,
        fallbackUrl: fallbackResetUrl,
        token,
        type: 'password-reset',
        state: redirect.state,
      });

      const provider = getEmailSender(emailConfig, c.env);
      if (!provider) {
        return { token, actionUrl: resetUrl, providerConfigured: false };
      }

      const locale = resolveEmailLocale(
        c.env,
        user.locale as string | null,
        parseAcceptLanguage(c.req.header('accept-language')),
      );
      const html = renderPasswordReset({
        appName: getAppName(c.env),
        resetUrl,
        token,
        expiresInMinutes: 60,
      }, resolveLocalizedString(getEmailTemplates(c.env)?.passwordReset, locale), locale);

      const defaultSubject = getDefaultSubject(locale, 'passwordReset')
        .replace(/\{\{appName\}\}/g, getAppName(c.env));
      const result = await sendMailWithHook(
        c.env, requireRequestBackground(c), provider, 'passwordReset', user.email as string,
        resolveSubject(c.env, 'passwordReset', defaultSubject, locale), html, locale,
      );
      return { token, actionUrl: resetUrl, providerConfigured: true, result };
    };

    if (mayReturnAuthDebugSecret(c.env, c.req.raw)) {
      const outcome = await performPasswordResetWork();
      if (!outcome) return c.json(completePrivatePasswordResetRequest());
      if (!outcome.providerConfigured) {
        return c.json({
          ok: true,
          message: 'Email provider not configured.',
          token: outcome.token,
          actionUrl: outcome.actionUrl,
        });
      }
      return c.json({
        ok: outcome.result?.success ?? false,
        messageId: outcome.result?.messageId,
        token: outcome.token,
        actionUrl: outcome.actionUrl,
      });
    }

    return c.json(completePrivatePasswordResetRequest({
      backgroundWork: performPasswordResetWork,
      waitUntil: (promise) => requireRequestBackground(c).waitUntil(promise),
    }));
  });

  // POST /reset-password — KV token→shardId lookup → direct Shard call
  const resetPassword = createRoute({
    operationId: 'authResetPassword',
    method: 'post',
    path: '/reset-password',
    tags: ['client'],
    summary: 'Reset password with token',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        token: z.string(),
        newPassword: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired token', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Blocked by hook', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(resetPassword, async (c) => {
    const body = await c.req.json<{ token: string; newPassword: string }>();
    if (!body.token) throw new FlareBaseError(400, 'Password reset token is required.', undefined, 'invalid-input');
    if (!body.newPassword) throw new FlareBaseError(400, 'New password is required.', undefined, 'invalid-input');
    if (body.newPassword.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }

    await ensureAuthActionAllowed(c, 'resetPassword', {
      token: body.token,
      newPassword: body.newPassword,
    });

    const db = getAuthDb(c);

    // Password policy validation
    const policyResult = await validatePassword(body.newPassword, getPasswordPolicyConfig(c.env));
    if (!policyResult.valid) {
      throw new FlareBaseError(400, policyResult.errors[0], { password: { code: 'password_policy', message: policyResult.errors.join('; ') } }, 'password-policy');
    }

    const row = await db.consumeEmailToken(body.token, 'password-reset');
    if (!row) throw new FlareBaseError(400, 'Invalid or expired password reset token.', undefined, 'invalid-token');

    const userId = row.userId as string;
    const resetTarget = await db.getUserById(userId);
    if (!resetTarget) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(resetTarget)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    await executeAuthHook(c.env, requireRequestBackground(c), 'beforePasswordReset', { userId }, {
      blocking: true,
      workerUrl: getWorkerUrl(c.req.url, c.env),
    });

    const newHash = await hashPassword(body.newPassword);
    await db.updateUser(userId, { passwordHash: newHash });

    // afterPasswordReset hook -- non-blocking
    const resetUser = await db.getUserById(userId);
    if (resetUser) {
      requireRequestBackground(c).waitUntil(
        executeAuthHook(c.env, requireRequestBackground(c), 'afterPasswordReset', authView.sanitizeUser(resetUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
      );
    }

    // Revoke all sessions (force re-login)
    await db.deleteAllUserSessions(userId);
    return c.json({ ok: true, message: 'Password reset. All sessions revoked.' });
  });

  // ─── WeChat Mini Program Signin ───

  const signinWeChatMiniProgram = createRoute({
    operationId: 'authSigninWeChatMiniProgram',
    method: 'post',
    path: '/wechat-miniprogram',
    tags: ['client'],
    summary: 'Sign in with WeChat Mini Program code',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.strictObject({
              code: z.string().min(1).max(512),
            }),
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid WeChat code', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Account disabled or denied', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'WeChat Mini Program not configured', content: { 'application/json': { schema: errorResponseSchema } } },
      502: { description: 'Upstream WeChat error', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signinWeChatMiniProgram, async (c) => {
    const creds = resolveWeChatMiniProgramConfig(c.env);
    if (!creds) {
      throw new FlareBaseError(
        404,
        'WeChat Mini Program authentication is not configured.',
        undefined,
        'provider-not-configured',
      );
    }

    const body = await c.req.json<{ code: string }>();
    await ensureAuthActionAllowed(c, 'signIn', { provider: WECHAT_MINIPROGRAM_PROVIDER_ID });

    const ip = getClientIP(c.env, c.req.raw);
    if (c.get('authRateLimitBypass') !== true) {
      const config = parseConfig(c.env);
      const signinLimit = getLimit(config, 'authSignin');
      const rateKey = `authSignin:wechat-miniprogram:${ip}`;
      if (!counter.check(rateKey, signinLimit.requests, signinLimit.windowSec)) {
        throw new FlareBaseError(429, 'Too many login attempts. Try again later.', undefined, 'rate-limited');
      }
      const signinLimiter = getRateLimitCeiling(c.env, 'authSignin');
      if (signinLimiter) {
        if ((await signinLimiter.limit({ key: rateKey })).success !== true) {
          throw new FlareBaseError(429, 'Too many login attempts. Try again later.', undefined, 'rate-limited');
        }
      }
    }

    const exchanged = await exchangeWeChatMiniProgramCode(body.code, creds);
    const db = getAuthDb(c);
    const bg = getRequestBackground(c);
    const hookBg: WorkerBackground = bg ?? { waitUntil: (p) => { void p; } };

    const { user, created } = await upsertExternalIdentity(
      db,
      {
        provider: WECHAT_MINIPROGRAM_PROVIDER_ID,
        providerUserId: exchanged.openid,
        customClaims: {
          openid: exchanged.openid,
          ...(exchanged.unionid ? { unionid: exchanged.unionid } : {}),
        },
      },
      { kv: getInternalKv(c.env), executionCtx: bg, mergeCustomClaims: true },
    );

    const userId = String(user.id);
    const rawUser = await db.getUserById(userId);
    const effectiveUser = rawUser ?? user;
    if (authView.isUserDisabled(effectiveUser)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    const sanitizedUser = rawUser ? authView.sanitizeUser(rawUser) : authView.sanitizeUser(user);
    try {
      await executeAuthHook(
        c.env,
        hookBg,
        created ? 'beforeSignUp' : 'beforeSignIn',
        sanitizedUser,
        {
          blocking: true,
          workerUrl: getWorkerUrl(c.req.url, c.env),
          authMethod: 'wechat-miniprogram',
          authProvider: WECHAT_MINIPROGRAM_PROVIDER_ID,
        },
      );
    } catch (hookErr) {
      if (created) {
        await db.deleteProvisionalUser?.(userId).catch(() => {});
        await invalidatePublicUserCache(userId, { kv: getInternalKv(c.env) }).catch(() => {});
      }
      throw hookErr;
    }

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

    const session = await createSessionAndTokens(
      c.env,
      userId,
      ip,
      c.req.header('user-agent') || '',
    );

    if (bg) {
      bg.waitUntil(
        executeAuthHook(
          c.env,
          bg,
          created ? 'afterSignUp' : 'afterSignIn',
          sanitizedUser,
          {
            workerUrl: getWorkerUrl(c.req.url, c.env),
            authMethod: 'wechat-miniprogram',
            authProvider: WECHAT_MINIPROGRAM_PROVIDER_ID,
          },
        ).catch(() => {}),
      );
    }

    return sessionResponse(c, {
      user: sanitizedUser,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
      created,
    });
  });

}
