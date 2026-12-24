import { getEmailSender, getPushSender, requireRequestBackground } from '../../lib/worker-bindings.js';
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
import { verifyRefreshTokenWithFallback, TokenExpiredError } from '../../lib/jwt.js';
import { getUserSecret, generateAccessToken, createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { validatePassword } from '../../lib/password-policy.js';
import { renderEmailChange } from '../../lib/email-templates.js';
import { getDefaultSubject } from '../../lib/email-translations.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import {
  clearRefreshCookie,
  rotateOAuthBrowserGeneration,
  isCookieAuthTransport,
  readRefreshCookie,
  sessionResponse,
} from '../../lib/auth-session-cookie.js';
import {
  executeAuthHook,
  getAppName,
  getAuthDb,
  getClientIP,
  getEmailConfig,
  getEmailTemplates,
  getPasswordPolicyConfig,
  isWithinRefreshTokenGrace,
  parseAcceptLanguage,
  requireAuth,
  resolveEmailLocale,
  resolveLocalizedString,
  resolveSubject,
  rotateRefreshTokenFlow,
  sendMailWithHook,
  syncUserPublic,
} from './shared.js';

export function registerAuthSessionsAccountRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Shard-routed routes (Refresh Token in body) ───

  const refresh = createRoute({
    operationId: 'authRefresh',
    method: 'post',
    path: '/refresh',
    tags: ['client'],
    summary: 'Refresh access token',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        refreshToken: z.string().optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid refresh token', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(refresh, async (c) => {
    const bodyText = await c.req.text();
    let body: { refreshToken?: string };
    try { body = bodyText.trim() ? JSON.parse(bodyText) : {}; } catch { throw new FlareBaseError(400, 'Invalid JSON.', undefined, 'invalid-json'); }
    const cookieTransport = isCookieAuthTransport(c);
    // Cookie wins when present. The body is accepted only when there is no
    // cookie, allowing a new SDK to exchange one legacy localStorage token once.
    const refreshToken = cookieTransport
      ? (readRefreshCookie(c) ?? body.refreshToken)
      : body.refreshToken;
    if (!refreshToken) {
      if (cookieTransport) {
        clearRefreshCookie(c);
        throw new FlareBaseError(401, 'Refresh session is not available.', undefined, 'invalid-refresh-token');
      }
      throw new FlareBaseError(400, 'Refresh token is required.', undefined, 'invalid-input');
    }

    const db = getAuthDb(c);
    try {
      await ensureAuthActionAllowed(c, 'refresh', {
        refreshToken,
      });

      // Verify the refresh token signature
      let tokenPayload;
      try {
        tokenPayload = await verifyRefreshTokenWithFallback(
          refreshToken,
          getUserSecret(c.env),
          c.env.JWT_USER_SECRET_OLD,
          c.env.JWT_USER_SECRET_OLD_AT,
        );
      } catch (err) {
        if (err instanceof TokenExpiredError) {
          throw new FlareBaseError(401, 'Refresh token expired.', undefined, 'refresh-token-expired');
        }
        throw new FlareBaseError(401, 'Invalid refresh token.', undefined, 'invalid-refresh-token');
      }

      const userId = tokenPayload.sub;

      // Use getSessionByRefreshToken which checks both current and previous tokens
      const result = await db.getSessionByRefreshToken(refreshToken, userId);

      if (!result) {
        throw new FlareBaseError(401, 'Invalid refresh token.', undefined, 'invalid-refresh-token');
      }

      const { session, matchType } = result;

      if (matchType === 'current') {
        // Normal rotation
        return sessionResponse(
          c,
          await rotateRefreshTokenFlow(c.env, requireRequestBackground(c), session, userId, getWorkerUrl(c.req.url, c.env)),
        );
      }

      // matchType === 'previous' — Grace Period check
      if (isWithinRefreshTokenGrace(session)) {
        // Within grace period — return current tokens without re-rotation
        const user = await db.getUserById(userId);
        if (!user) throw new FlareBaseError(401, 'User not found.', undefined, 'invalid-credentials');
        if (authView.isUserDisabled(user)) {
          throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
        }
        const sessionId = session.id as string;
        return sessionResponse(c, {
          user: authView.sanitizeUser(user),
          accessToken: await generateAccessToken(c.env, user, undefined, sessionId),
          refreshToken: session.refreshToken as string,
          sessionId,
        });
      }

      // Beyond grace period — token theft suspected! Revoke session
      await db.deleteSession(session.id as string);
      throw new FlareBaseError(401, 'Refresh token reuse detected. Session revoked.', undefined, 'refresh-token-reused');
    } catch (err) {
      if (
        cookieTransport
        && err instanceof FlareBaseError
        && (err.code === 401 || err.code === 403)
      ) {
        clearRefreshCookie(c);
      }
      throw err;
    }
  });

  const signout = createRoute({
    operationId: 'authSignout',
    method: 'post',
    path: '/signout',
    tags: ['client'],
    summary: 'Sign out and revoke refresh token',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        refreshToken: z.string().optional(),
        pushDeviceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid refresh token', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signout, async (c) => {
    const cookieTransport = isCookieAuthTransport(c);
    if (cookieTransport) rotateOAuthBrowserGeneration(c);
    try {
      const bodyText = await c.req.text();
      let body: { refreshToken?: string; pushDeviceId?: string };
      try { body = bodyText.trim() ? JSON.parse(bodyText) : {}; } catch { throw new FlareBaseError(400, 'Invalid JSON.', undefined, 'invalid-json'); }
      if (
        body.pushDeviceId !== undefined
        && (typeof body.pushDeviceId !== 'string'
          || body.pushDeviceId.length < 1
          || body.pushDeviceId.length > 128
          || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(body.pushDeviceId))
      ) {
        throw new FlareBaseError(400, 'Invalid push device ID.', undefined, 'validation-failed');
      }
      const refreshToken = cookieTransport
        ? (readRefreshCookie(c) ?? body.refreshToken)
        : body.refreshToken;
      if (!refreshToken) {
        if (cookieTransport) {
          clearRefreshCookie(c);
          return c.json({ ok: true });
        }
        throw new FlareBaseError(400, 'Refresh token is required.', undefined, 'invalid-input');
      }

      await ensureAuthActionAllowed(c, 'signOut', {
        refreshToken,
      });

      const db = getAuthDb(c);
      let tokenPayload;
      try {
        tokenPayload = await verifyRefreshTokenWithFallback(
          refreshToken,
          getUserSecret(c.env),
          c.env.JWT_USER_SECRET_OLD,
          c.env.JWT_USER_SECRET_OLD_AT,
        );
      } catch (err) {
        if (err instanceof TokenExpiredError) {
          throw new FlareBaseError(401, 'Refresh token expired.', undefined, 'refresh-token-expired');
        }
        throw new FlareBaseError(401, 'Invalid refresh token.', undefined, 'invalid-refresh-token');
      }

      const userId = tokenPayload.sub;
      const sessionResult = await db.getSessionByRefreshToken(refreshToken, userId);
      if (!sessionResult) {
        throw new FlareBaseError(401, 'Invalid refresh token.', undefined, 'invalid-refresh-token');
      }

      // beforeSignOut hook — blocking
      await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignOut', { userId }, { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

      // Optional push cleanup is authenticated by the verified refresh session,
      // scoped to that exact user, and completed before revocation. A storage
      // failure leaves the session valid so a local-first SDK can retain its
      // durable retry authority instead of reporting a partially completed signout.
      if (body.pushDeviceId) {
        try {
          const device = (await db.getDevicesForUser(userId))
            .find((candidate) => candidate.deviceId === body.pushDeviceId);
          if (device?.token) {
            const provider = getPushSender(parseConfig(c.env).push, c.env);
            if (provider) await provider.unsubscribeTokenFromTopic(device.token, 'all').catch(() => {});
          }
          // Missing devices are an idempotent success; ownership is implicit in
          // the user-scoped lookup/removal and cannot affect another account.
          await db.unregisterToken(userId, body.pushDeviceId);
        } catch {
          throw new FlareBaseError(
            503,
            'Push device cleanup failed; the session was not revoked. Retry sign-out.',
            undefined,
            'push-cleanup-failed',
          );
        }
      }

      // Revoke the exact session already verified before the blocking hook. The
      // refresh token may rotate more than once while that hook is awaiting.
      await db.deleteSession(sessionResult.session.id as string);

      // afterSignOut hook — non-blocking
      requireRequestBackground(c).waitUntil(
        executeAuthHook(c.env, requireRequestBackground(c), 'afterSignOut', { userId }, { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
      );

      if (cookieTransport) {
        clearRefreshCookie(c);
      }
      return c.json({ ok: true, pushUnregistered: Boolean(body.pushDeviceId) });
    } catch (err) {
      // Only an invalid/expired session makes the refresh cookie unusable. A 403
      // from an access rule or blocking beforeSignOut hook intentionally leaves
      // both the cookie and server session valid, so the SDK can surface the
      // denied revocation instead of claiming a durable sign-out.
      if (
        cookieTransport
        && err instanceof FlareBaseError
        && err.code === 401
      ) {
        clearRefreshCookie(c);
      }
      throw err;
    }
  });

  // ─── Shard-routed routes (Access Token in header) ───

  // POST /change-password — verify current password, set new one
  const changePassword = createRoute({
    operationId: 'authChangePassword',
    method: 'post',
    path: '/change-password',
    tags: ['client'],
    summary: 'Change password for authenticated user',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        currentPassword: z.string(),
        newPassword: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required or invalid password', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(changePassword, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const bodyText = await c.req.text();
    let body: { currentPassword: string; newPassword: string };
    try { body = JSON.parse(bodyText); } catch { throw new FlareBaseError(400, 'Invalid JSON.', undefined, 'invalid-json'); }
    if (!body.currentPassword || !body.newPassword) {
      throw new FlareBaseError(400, 'currentPassword and newPassword are required.', undefined, 'invalid-input');
    }
    if (body.newPassword.length < 8) {
      throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
    }
    if (body.newPassword.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }
    await ensureAuthActionAllowed(c, 'changePassword', {
      userId,
      newPasswordLength: body.newPassword.length,
    });

    const db = getAuthDb(c);

    // Password policy validation
    const policyResult = await validatePassword(body.newPassword, getPasswordPolicyConfig(c.env));
    if (!policyResult.valid) {
      throw new FlareBaseError(400, policyResult.errors[0], { password: { code: 'password_policy', message: policyResult.errors.join('; ') } }, 'password-policy');
    }

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) throw new FlareBaseError(403, 'Account is disabled.', undefined, 'account-disabled');
    if (!user.passwordHash) {
      throw new FlareBaseError(403, 'This account uses OAuth sign-in. Password login is not available.', undefined, 'oauth-only');
    }
    if (user.isAnonymous === 1) {
      throw new FlareBaseError(403, 'Anonymous accounts cannot change password.', undefined, 'anonymous-not-allowed');
    }

    const valid = await verifyPassword(body.currentPassword, user.passwordHash as string);
    if (!valid) {
      throw new FlareBaseError(401, 'Current password is incorrect.', undefined, 'invalid-password');
    }

    // beforePasswordReset hook
    await executeAuthHook(c.env, requireRequestBackground(c), 'beforePasswordReset', { userId }, { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

    // Update password
    const newHash = await hashPassword(body.newPassword);
    await db.updateUser(userId, { passwordHash: newHash });

    // afterPasswordReset hook — non-blocking
    const changedUser = await db.getUserById(userId);
    if (changedUser) {
      requireRequestBackground(c).waitUntil(
        executeAuthHook(c.env, requireRequestBackground(c), 'afterPasswordReset', authView.sanitizeUser(changedUser), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
      );
    }

    // Revoke all sessions + create new session
    await db.deleteAllUserSessions(userId);
    const ip = getClientIP(c.env, c.req.raw);
    const userAgent = c.req.header('user-agent') || 'change-password';
    const session = await createSessionAndTokens(c.env, userId, ip, userAgent);

    // Re-read user
    const updatedUser = await db.getUserById(userId);
    if (updatedUser) {
      syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(updatedUser));
    }

    return sessionResponse(c, {
      user: updatedUser ? authView.sanitizeUser(updatedUser) : null,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

  // ─── Email Change (authenticated) ───

  // POST /change-email — request email change (password re-confirm + verification email)
  const changeEmail = createRoute({
    operationId: 'authChangeEmail',
    method: 'post',
    path: '/change-email',
    tags: ['client'],
    summary: 'Request email change with password confirmation',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        newEmail: z.string(),
        password: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Password verification failed', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Email already registered', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(changeEmail, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const body = await c.req.json<{
      newEmail: string;
      password: string;
      redirectUrl?: string;
      state?: string;
    }>();

    if (!body.newEmail || !body.password) {
      throw new FlareBaseError(400, 'newEmail and password are required.', undefined, 'invalid-input');
    }

    const newEmail = body.newEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    }
    const redirect = parseClientRedirectInput(c.env, body, c.req.raw);
    await ensureAuthActionAllowed(c, 'changeEmail', { userId, newEmail });

    // Rate limit per user
    if (c.get('authRateLimitBypass') !== true) {
      const rateKey = `email-change-rate:${userId}`;
      if (!counter.check(rateKey, 3, 3600)) {
        throw new FlareBaseError(429, 'Too many email change requests. Try again later.', undefined, 'rate-limited');
      }
    }

    const db = getAuthDb(c);

    // 1. Check new email is not already registered
    const existing = await db.lookupEmail(newEmail);
    if (existing) {
      throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
    }

    // 2. Verify password directly in D1
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (!user.passwordHash) {
      throw new FlareBaseError(403, 'This account uses OAuth sign-in. Password-based email change is not available.', undefined, 'oauth-only');
    }
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    const valid = await verifyPassword(body.password, user.passwordHash as string);
    if (!valid) {
      throw new FlareBaseError(401, 'Password verification failed.', undefined, 'invalid-password');
    }

    const oldEmail = user.email as string;

    // 3. Generate a single-use verification token in the auth DB.
    const token = crypto.randomUUID();
    await db.issueAuthChallenge({
      kind: 'email-change',
      lookupKey: token,
      userId,
      subject: newEmail,
      payload: JSON.stringify({ newEmail, oldEmail }),
      ttlSeconds: 86400,
      maxAttempts: 1,
      replaceUserKind: true,
    });

    // 4. Send verification email to the NEW email address
    const provider = getEmailSender(getEmailConfig(c.env), c.env);
    if (provider) {
      const appName = getAppName(c.env);
      const emailCfg = getEmailConfig(c.env);
      const fallbackVerifyUrl = emailCfg?.emailChangeUrl
        ? emailCfg.emailChangeUrl.replace('{token}', token)
        : `#verify-email-change?token=${token}`;
      const verifyUrl = buildEmailActionUrl({
        redirectUrl: redirect.redirectUrl,
        fallbackUrl: fallbackVerifyUrl,
        token,
        type: 'email-change',
        state: redirect.state,
      });

      const locale = resolveEmailLocale(c.env, user.locale as string | null, parseAcceptLanguage(c.req.header('accept-language')));
      const html = renderEmailChange({
        appName,
        verifyUrl,
        token,
        newEmail,
        expiresInHours: 24,
      }, resolveLocalizedString(getEmailTemplates(c.env)?.emailChange, locale), locale);

      const defaultSubject = getDefaultSubject(locale, 'emailChange').replace(/\{\{appName\}\}/g, appName);
      try {
        await sendMailWithHook(
          c.env, requireRequestBackground(c), provider, 'emailChange', newEmail,
          resolveSubject(c.env, 'emailChange', defaultSubject, locale), html, locale,
        );
      } catch (err) {
        await db.consumeAuthChallenge('email-change', token).catch(() => {});
        throw err;
      }
    }

    if (mayReturnAuthDebugSecret(c.env, c.req.raw, !provider)) {
      const emailCfg = getEmailConfig(c.env);
      const fallbackVerifyUrl = emailCfg?.emailChangeUrl
        ? emailCfg.emailChangeUrl.replace('{token}', token)
        : `#verify-email-change?token=${token}`;
      const actionUrl = buildEmailActionUrl({
        redirectUrl: redirect.redirectUrl,
        fallbackUrl: fallbackVerifyUrl,
        token,
        type: 'email-change',
        state: redirect.state,
      });
      return c.json({ ok: true, token, actionUrl });
    }

    return c.json({ ok: true });
  });

  // POST /verify-email-change — verify token + swap email
  const verifyEmailChange = createRoute({
    operationId: 'authVerifyEmailChange',
    method: 'post',
    path: '/verify-email-change',
    tags: ['client'],
    summary: 'Verify email change token',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        token: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired token', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Email already registered', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(verifyEmailChange, async (c) => {
    const body = await c.req.json<{ token: string }>();
    if (!body.token) throw new FlareBaseError(400, 'Verification token is required.', undefined, 'invalid-input');

    await ensureAuthActionAllowed(c, 'verifyEmailChange', body as unknown as Record<string, unknown>);

    const db = getAuthDb(c);

    const challenge = await db.consumeAuthChallenge('email-change', body.token);

    if (!challenge?.userId || !challenge.payload) {
      throw new FlareBaseError(400, 'Invalid or expired email change token.', undefined, 'invalid-token');
    }
    let payload: { newEmail: string; oldEmail: string };
    try {
      payload = JSON.parse(challenge.payload) as { newEmail: string; oldEmail: string };
    } catch {
      throw new FlareBaseError(400, 'Invalid email change token.', undefined, 'invalid-token');
    }
    const userId = challenge.userId;
    const { newEmail, oldEmail } = payload;
    if (
      typeof newEmail !== 'string'
      || typeof oldEmail !== 'string'
      || challenge.subject !== newEmail
    ) {
      throw new FlareBaseError(400, 'Invalid email change token.', undefined, 'invalid-token');
    }

    const currentUser = await db.getUserById(userId);
    if (!currentUser) {
      throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    }
    if (authView.isUserDisabled(currentUser)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }
    if (currentUser.email !== oldEmail) {
      throw new FlareBaseError(409, 'Email changed after this request was issued. Request a new change token.', undefined, 'conflict');
    }

    // 2. Check new email is still not registered (race condition check)
    const existing = await db.lookupEmail(newEmail);
    if (existing) {
      throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
    }

    // 4. Register new email as pending in D1
    let emailReservationId: string;
    try {
      emailReservationId = await db.registerEmailPending(newEmail, userId);
    } catch (err) {
      if (['EMAIL_ALREADY_REGISTERED', 'EMAIL_RESERVATION_CONFLICT'].includes((err as Error).message)) {
        throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
      }
      throw new FlareBaseError(500, 'Email change failed.', undefined, 'internal-error');
    }

    // 5. Update + confirm + remove the prior identity atomically.
    try {
      await db.finalizeEmailIdentity({
        userId,
        expectedAuthRevision: Number(currentUser.authRevision ?? 0),
        value: newEmail,
        reservationId: emailReservationId,
        updates: { email: newEmail, verified: true },
        previousValue: oldEmail,
      });
    } catch (error) {
      await db.deleteEmailPending(newEmail, userId, emailReservationId).catch(() => {});
      if (error instanceof Error && error.message === 'EMAIL_FINALIZATION_CONFLICT') {
        throw new FlareBaseError(409, 'Account changed while updating email. Request a new change token.', undefined, 'auth-state-changed');
      }
      throw new FlareBaseError(
        500,
        'Email change failed. Please try again.',
        undefined,
        'internal-error',
      );
    }

    // Sync _users_public
    const user = await db.getUserById(userId);
    if (user) {
      syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(user));
    }

    return c.json({ ok: true, user: user ? authView.sanitizeUser(user) : { id: userId, email: newEmail } });
  });

}
