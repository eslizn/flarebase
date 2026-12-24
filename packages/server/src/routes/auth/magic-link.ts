import { getEmailSender, requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { counter } from '../../middleware/rate-limit.js';
import { parseConfig } from '../../lib/runtime-config.js';
import {
  buildEmailActionUrl,
  parseClientRedirectInput,
} from '../../lib/auth-redirect.js';
import { mayReturnAuthDebugSecret } from '../../lib/auth-debug.js';
import { createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { generateId } from '../../lib/uuid.js';
import { renderMagicLink } from '../../lib/email-templates.js';
import { getDefaultSubject } from '../../lib/email-translations.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  executeAuthHook,
  getAppName,
  getAuthDb,
  getClientIP,
  getEmailConfig,
  getEmailTemplates,
  getMagicLinkConfig,
  getMfaConfig,
  healEmailIndexFromCanonicalUser,
  issueMfaTicket,
  parseAcceptLanguage,
  parseTTLtoMs,
  resolveEmailLocale,
  resolveLocalizedString,
  resolveSubject,
  sendMailWithHook,
  syncUserPublic,
} from './shared.js';

export function registerAuthMagicLinkRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Magic Link (D1 Control Plane) ───

  const signinMagicLink = createRoute({
    operationId: 'authSigninMagicLink',
    method: 'post',
    path: '/signin/magic-link',
    tags: ['client'],
    summary: 'Send magic link to email',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Magic link not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signinMagicLink, async (c) => {
    const body = await c.req.json<{
      email: string;
      redirectUrl?: string;
      state?: string;
    }>();
    if (!body.email) {
      throw new FlareBaseError(400, 'Email is required.', undefined, 'invalid-input');
    }
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    }
    const redirect = parseClientRedirectInput(c.env, body, c.req.raw);

    await ensureAuthActionAllowed(c, 'signInMagicLink', body as unknown as Record<string, unknown>);

    const config = c.env ? parseConfig(c.env) : undefined;
    if (!config?.auth?.magicLink?.enabled) {
      throw new FlareBaseError(404, 'Magic link authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    if (c.get('authRateLimitBypass') !== true) {
      const emailRateKey = `magic-link-rate:${body.email}`;
      if (!counter.check(emailRateKey, 5, 3600)) {
        throw new FlareBaseError(429, 'Too many magic link requests for this email. Try again later.', undefined, 'rate-limited');
      }
    }

    const autoCreate = config.auth.magicLink.autoCreate !== false; // default true

    // Look up email in D1
    let record = await getAuthDb(c).lookupEmail(body.email);

    const db = getAuthDb(c);
    if (!record) record = await healEmailIndexFromCanonicalUser(db, body.email);
    let debugToken: string | undefined;
    let debugActionUrl: string | undefined;

    if (record) {
      // Existing user — send magic link directly via D1
      const { userId } = record;
      const user = await db.getUserById(userId);
      if (!user) return c.json({ ok: true }); // Don't reveal details
      if (!user.email) return c.json({ ok: true });

      const magicLinkConfig = getMagicLinkConfig(c.env);
      const tokenTTL = magicLinkConfig?.tokenTTL ?? '15m';
      const ttlMs = parseTTLtoMs(tokenTTL);

      const token = crypto.randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlMs);
      await db.replaceEmailToken({
        token,
        userId,
        type: 'magic-link',
        expiresAt: expiresAt.toISOString(),
      });

      const provider = getEmailSender(getEmailConfig(c.env), c.env);
      const emailCfg = getEmailConfig(c.env);
      const fallbackMagicLinkUrl = emailCfg?.magicLinkUrl
        ? emailCfg.magicLinkUrl.replace('{token}', token)
        : `#magic-link?token=${token}`;
      const magicLinkUrl = buildEmailActionUrl({
        redirectUrl: redirect.redirectUrl,
        fallbackUrl: fallbackMagicLinkUrl,
        token,
        type: 'magic-link',
        state: redirect.state,
      });
      if (mayReturnAuthDebugSecret(c.env, c.req.raw, !provider)) {
        debugToken = token;
        debugActionUrl = magicLinkUrl;
      }
      if (provider) {
        const locale = resolveEmailLocale(c.env, user.locale as string | null, parseAcceptLanguage(c.req.header('accept-language')));
        const html = renderMagicLink({
          appName: getAppName(c.env),
          magicLinkUrl,
          expiresInMinutes: Math.round(ttlMs / 60000),
        }, resolveLocalizedString(getEmailTemplates(c.env)?.magicLink, locale), locale);

        const defaultSubject = getDefaultSubject(locale, 'magicLink').replace(/\{\{appName\}\}/g, getAppName(c.env));
        await sendMailWithHook(
          c.env, requireRequestBackground(c), provider, 'magicLink', user.email as string,
          resolveSubject(c.env, 'magicLink', defaultSubject, locale), html, locale,
        );
      }
    } else if (autoCreate) {
      // Auto-create user + send magic link
      const userId = generateId();
      const reqLocale = parseAcceptLanguage(c.req.header('accept-language'));
      let emailReservationId: string | null = null;

      try {
        // beforeSignUp hook
        await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignUp', {
          id: userId, email: body.email, displayName: null, avatarUrl: null,
        }, { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

        try {
          emailReservationId = await db.registerEmailPending(body.email, userId);
        } catch (err) {
          if (['EMAIL_ALREADY_REGISTERED', 'EMAIL_RESERVATION_CONFLICT'].includes((err as Error).message)) {
            return c.json({ ok: true });
          }
          throw new FlareBaseError(500, 'Magic link request failed.', undefined, 'internal-error');
        }

        // Create user with no password; verified remains false until link is redeemed.
        await db.createUser({
          userId,
          email: body.email,
          passwordHash: '',
          emailVisibility: 'private',
          role: 'user',
          verified: false,
          locale: reqLocale ?? 'en',
        });

        await db.confirmEmail(body.email, userId, emailReservationId!);

        // Send magic link token
        const magicLinkConfig = getMagicLinkConfig(c.env);
        const tokenTTL = magicLinkConfig?.tokenTTL ?? '15m';
        const ttlMs = parseTTLtoMs(tokenTTL);

        const token = crypto.randomUUID();
        const tokenNow = new Date();
        const expiresAt = new Date(tokenNow.getTime() + ttlMs);
        await db.createEmailToken({
          token,
          userId,
          type: 'magic-link',
          expiresAt: expiresAt.toISOString(),
        });

        const provider = getEmailSender(getEmailConfig(c.env), c.env);
        const emailCfg = getEmailConfig(c.env);
        const fallbackMagicLinkUrl = emailCfg?.magicLinkUrl
          ? emailCfg.magicLinkUrl.replace('{token}', token)
          : `#magic-link?token=${token}`;
        const magicLinkUrl = buildEmailActionUrl({
          redirectUrl: redirect.redirectUrl,
          fallbackUrl: fallbackMagicLinkUrl,
          token,
          type: 'magic-link',
          state: redirect.state,
        });
        if (mayReturnAuthDebugSecret(c.env, c.req.raw, !provider)) {
          debugToken = token;
          debugActionUrl = magicLinkUrl;
        }
        if (provider) {
          const locale = resolveEmailLocale(c.env, reqLocale);
          const html = renderMagicLink({
            appName: getAppName(c.env),
            magicLinkUrl,
            expiresInMinutes: Math.round(ttlMs / 60000),
          }, resolveLocalizedString(getEmailTemplates(c.env)?.magicLink, locale), locale);

          const defaultSubject = getDefaultSubject(locale, 'magicLink').replace(/\{\{appName\}\}/g, getAppName(c.env));
          await sendMailWithHook(
            c.env, requireRequestBackground(c), provider, 'magicLink', body.email,
            resolveSubject(c.env, 'magicLink', defaultSubject, locale), html, locale,
          );
        }

        const user = await db.getUserById(userId);
        if (user) {
          syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(user));
          requireRequestBackground(c).waitUntil(
            executeAuthHook(c.env, requireRequestBackground(c), 'afterSignUp', authView.sanitizeUser(user), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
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
    // else: !autoCreate && !record → return ok (don't reveal email existence)

    return c.json(debugToken
      ? { ok: true, token: debugToken, actionUrl: debugActionUrl }
      : { ok: true });
  });

  const verifyMagicLink = createRoute({
    operationId: 'authVerifyMagicLink',
    method: 'post',
    path: '/verify-magic-link',
    tags: ['client'],
    summary: 'Verify magic link token',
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

  authRoute.openapi(verifyMagicLink, async (c) => {
    const body = await c.req.json<{ token: string }>();
    if (!body.token) throw new FlareBaseError(400, 'Magic link token is required.', undefined, 'invalid-input');

    await ensureAuthActionAllowed(c, 'verifyMagicLink', body as unknown as Record<string, unknown>);

    const db = getAuthDb(c);
    const ip = getClientIP(c.env, c.req.raw);

    const tokenRow = await db.consumeEmailToken(body.token, 'magic-link');
    if (!tokenRow) {
      throw new FlareBaseError(400, 'Invalid or expired magic link token.', undefined, 'invalid-token');
    }

    const userId = tokenRow.userId as string;
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');

    // Disabled user check
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    // Mark email as verified if not already, clearing any unverified pre-planted password
    let updatedUser = user;
    if (!user.verified) {
      await db.updateUser(userId, {
        verified: true,
        ...(user.passwordHash ? { passwordHash: null } : {}),
      });
      updatedUser = (await db.getUserById(userId)) || { ...user, verified: 1, ...(user.passwordHash ? { passwordHash: null } : {}) };
    }

    // beforeSignIn hook
    await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignIn', authView.sanitizeUser(updatedUser), { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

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

    // Lazy cleanup of expired sessions
    await db.cleanExpiredSessionsForUser(userId);

    // Create session
    const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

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

}
