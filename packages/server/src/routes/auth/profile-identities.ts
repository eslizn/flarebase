import { requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import type { AuthContext } from '../../middleware/auth.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { signRefreshToken, parseDuration } from '../../lib/jwt.js';
import { getUserSecret, getRefreshTokenTTL, generateAccessToken } from '../../lib/auth-session-issuer.js';
import { hashPassword } from '../../lib/password.js';
import { validatePassword } from '../../lib/password-policy.js';
import { encryptSecret } from '../../lib/totp.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { clearRefreshCookie, isCookieAuthTransport, sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  AuthSessionAuthorityUnavailableError,
  isAuthSessionActive,
} from '../../lib/auth-session-authority.js';
import {
  EMAIL_LINK_COMPLETION_TTL_MS,
  EmailLinkUpgradeCompletionPayload,
  RecoveredEmailLinkUpgrade,
  createEmailLinkPasswordProof,
  deriveEmailLinkCompletionIds,
  emailLinkCompletionEncryptionKey,
  getAuthDb,
  getClientIP,
  getIdentityState,
  getPasskeysConfig,
  getPasswordPolicyConfig,
  healEmailIndexFromCanonicalUser,
  recoverEmailLinkUpgrade,
  requireAuth,
  syncUserPublic,
} from './shared.js';

export function registerAuthProfileIdentitiesRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── GET /me — Current authenticated user info ──────────────

  const getMe = createRoute({
    operationId: 'authGetMe',
    method: 'get',
    path: '/me',
    tags: ['client'],
    summary: 'Get current authenticated user info',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(getMe, async (c) => {
    const auth = c.get('auth');
    if (!auth) {
      return c.json({ code: 401, message: 'Authentication required.' }, 401);
    }
    const userId = requireAuth(auth);
    await ensureAuthActionAllowed(c, 'getMe', { userId });
    const db = getAuthDb(c);

    const user = await db.getUserById(userId);
    if (!user) return c.json({ code: 404, message: 'User not found' }, 404);

    return c.json({ user: authView.sanitizeUser(user) });
  });

  const updateProfile = createRoute({
    operationId: 'authUpdateProfile',
    method: 'patch',
    path: '/profile',
    tags: ['client'],
    summary: 'Update user profile',
    request: {
      body: { content: { 'application/json': { schema: z.object({}).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(updateProfile, async (c) => {
    const auth = c.get('auth');
    const userId = requireAuth(auth);
    const db = getAuthDb(c);

    const body = c.req.valid('json') as {
      displayName?: string;
      avatarUrl?: string;
      emailVisibility?: 'public' | 'private';
      metadata?: Record<string, unknown>;
      locale?: string | null;
    };
    await ensureAuthActionAllowed(c, 'updateProfile', {
      userId,
      ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
      ...(body.avatarUrl !== undefined ? { avatarUrl: body.avatarUrl } : {}),
      ...(body.emailVisibility !== undefined ? { emailVisibility: body.emailVisibility } : {}),
      ...(body.locale !== undefined ? { locale: body.locale } : {}),
      ...(body.metadata !== undefined ? { metadata: body.metadata } : {}),
    });

    const updates: Record<string, unknown> = {};

    if (body.displayName !== undefined) {
      if (typeof body.displayName === 'string' && body.displayName.length > 200) {
        throw new FlareBaseError(400, 'Display name must not exceed 200 characters.', undefined, 'display-name-too-long');
      }
      updates.displayName = body.displayName;
    }
    if (body.avatarUrl !== undefined) {
      if (typeof body.avatarUrl === 'string' && body.avatarUrl.length > 2048) {
        throw new FlareBaseError(400, 'Avatar URL must not exceed 2048 characters.', undefined, 'invalid-input');
      }
      updates.avatarUrl = body.avatarUrl;
    }

    // User-writable metadata (16KB limit)
    if (body.metadata !== undefined) {
      const metadataStr = JSON.stringify(body.metadata);
      if (metadataStr.length > 16384) {
        throw new FlareBaseError(400, 'metadata exceeds 16KB limit.', undefined, 'invalid-input');
      }
      updates.metadata = metadataStr;
    }

    // User locale preference for i18n emails
    if (body.locale !== undefined) {
      const localeVal = body.locale;
      if (localeVal !== null && !/^[a-z]{2}(-[A-Z]{2})?$/.test(localeVal as string)) {
        throw new FlareBaseError(400, 'Invalid locale format. Use ISO 639-1 (e.g. "en", "ko", "ja-JP").', undefined, 'invalid-locale');
      }
      updates.locale = localeVal ?? 'en';
    }

    // emailVisibility change handling
    let isPrivacyDowngrade = false;
    let previousVisibility: string | null = null;

    if (body.emailVisibility !== undefined) {
      if (!['public', 'private'].includes(body.emailVisibility)) {
        throw new FlareBaseError(400, 'emailVisibility must be "public" or "private".', undefined, 'invalid-input');
      }
      isPrivacyDowngrade = body.emailVisibility === 'private';
      if (isPrivacyDowngrade) {
        const current = await db.getUserById(userId);
        previousVisibility = (current?.emailVisibility as string) ?? 'private';
      }
      updates.emailVisibility = body.emailVisibility;
    }

    if (Object.keys(updates).length === 0) {
      throw new FlareBaseError(400, 'No valid fields to update. Allowed fields: displayName, avatarUrl, emailVisibility, metadata.', undefined, 'no-fields-to-update');
    }

    await db.updateUser(userId, updates);

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');

    // Sync _users_public
    if (isPrivacyDowngrade && previousVisibility === 'public') {
      // Synchronous processing for privacy downgrade
      try {
        await syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(user), true);
      } catch {
        // Compensating transaction: restore previous emailVisibility
        await db.updateUser(userId, { emailVisibility: previousVisibility });
        throw new FlareBaseError(500, 'Privacy setting change failed. Please try again.', undefined, 'internal-error');
      }
    } else {
      syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(user));
    }

    // displayName is included in JWT, so issue fresh tokens when it changes
    if (body.displayName !== undefined) {
      const accessToken = await generateAccessToken(c.env, user, undefined, auth?.sessionId);
      return c.json({ user: authView.sanitizeUser(user), accessToken });
    }

    return c.json({ user: authView.sanitizeUser(user) });
  });

  const getSessions = createRoute({
    operationId: 'authGetSessions',
    method: 'get',
    path: '/sessions',
    tags: ['client'],
    summary: 'List active sessions',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(getSessions, async (c) => {
    const auth = c.get('auth');
    const userId = requireAuth(auth);
    await ensureAuthActionAllowed(c, 'getSessions', { userId });
    const db = getAuthDb(c);

    const sessions = await db.listUserSessions(userId);

    return c.json({
      sessions: sessions.map((session) => ({
        ...session,
        current: Boolean(auth?.sessionId && session.id === auth.sessionId),
      })),
    });
  });

  const deleteSession = createRoute({
    operationId: 'authDeleteSession',
    method: 'delete',
    path: '/sessions/{id}',
    tags: ['client'],
    summary: 'Delete a session',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Session not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(deleteSession, async (c) => {
    const auth = c.get('auth');
    const userId = requireAuth(auth);
    const db = getAuthDb(c);
    const sessionId = c.req.param('id')!;
    await ensureAuthActionAllowed(c, 'deleteSession', { userId, sessionId });

    await db.deleteSessionForUser(sessionId, userId);

    if (isCookieAuthTransport(c) && auth?.sessionId === sessionId) {
      clearRefreshCookie(c);
    }

    return c.json({ ok: true });
  });

  const getIdentities = createRoute({
    operationId: 'authGetIdentities',
    method: 'get',
    path: '/identities',
    tags: ['client'],
    summary: 'List linked sign-in identities for the current user',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(getIdentities, async (c) => {
    const userId = requireAuth(c.get('auth'));
    await ensureAuthActionAllowed(c, 'getIdentities', { userId });
    const db = getAuthDb(c);

    const { user, oauthAccounts, summary } = await getIdentityState(c.env, db, userId);

    return c.json({
      identities: oauthAccounts.map((account) => ({
        id: account.id,
        kind: 'oauth',
        provider: account.provider,
        providerUserId: account.providerUserId,
        createdAt: account.createdAt,
        canUnlink: summary.total > 1,
      })),
      methods: {
        ...summary,
        email: typeof user.email === 'string' ? user.email : null,
        phone: typeof user.phone === 'string' ? user.phone : null,
      },
    });
  });

  const deleteIdentity = createRoute({
    operationId: 'authDeleteIdentity',
    method: 'delete',
    path: '/identities/{identityId}',
    tags: ['client'],
    summary: 'Unlink a linked sign-in identity',
    request: {
      params: z.object({ identityId: z.string() }),
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Cannot unlink the last sign-in method', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Identity not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(deleteIdentity, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const db = getAuthDb(c);
    const identityId = c.req.param('identityId')!;
    await ensureAuthActionAllowed(c, 'deleteIdentity', { userId, identityId });

    const { user, oauthAccounts, summary } = await getIdentityState(c.env, db, userId);
    const identity = oauthAccounts.find((account) => account.id === identityId);
    if (!identity) {
      throw new FlareBaseError(404, 'Identity not found.', undefined, 'not-found');
    }
    if (summary.total <= 1) {
      throw new FlareBaseError(400, 'Cannot unlink the last sign-in method.', undefined, 'invalid-input');
    }

    try {
      await db.deleteOAuthIdentity({
        accountId: identity.id,
        userId,
        provider: identity.provider,
        providerUserId: identity.providerUserId,
        remainingMethodGuard: {
          independentMethodCount: summary.total - summary.oauthCount - summary.passkeyCount,
          includePasskeys: !!getPasskeysConfig(c.env)?.enabled,
          expectedAuthRevision: Number(user.authRevision ?? 0),
        },
      });
    } catch (error) {
      if ((error as Error).message === 'LAST_SIGN_IN_METHOD') {
        throw new FlareBaseError(400, 'Cannot unlink the last sign-in method.', undefined, 'invalid-input');
      }
      throw error;
    }

    const next = await getIdentityState(c.env, db, userId);
    return c.json({
      ok: true,
      identities: next.oauthAccounts.map((account) => ({
        id: account.id,
        kind: 'oauth',
        provider: account.provider,
        providerUserId: account.providerUserId,
        createdAt: account.createdAt,
        canUnlink: next.summary.total > 1,
      })),
      methods: next.summary,
    });
  });

  // ─── Anonymous → Email/Password linking ───

  const linkEmail = createRoute({
    operationId: 'authLinkEmail',
    method: 'post',
    path: '/link/email',
    tags: ['client'],
    summary: 'Link email and password to existing account',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
        password: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Email already registered', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(linkEmail, async (c) => {
    if (parseConfig(c.env)?.auth?.emailAuth === false) {
      throw new FlareBaseError(403, 'Email/password authentication is disabled.', undefined, 'auth-method-disabled');
    }
    const auth = c.get('auth') as AuthContext | null;
    const userId = requireAuth(auth);
    const db = getAuthDb(c);
    const body = await c.req.json<{ email: string; password: string }>();

    if (!body.email || !body.password) {
      throw new FlareBaseError(400, 'Email and password are required.', undefined, 'invalid-input');
    }
    const email = body.email.trim().toLowerCase();
    if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new FlareBaseError(400, 'Invalid email format. Please provide a valid email address.', undefined, 'invalid-email');
    }
    if (body.password.length < 8) {
      throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
    }
    if (body.password.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }

    const completionResponse = (completion: RecoveredEmailLinkUpgrade) => {
      syncUserPublic(
        c.env,
        requireRequestBackground(c),
        userId,
        authView.buildPublicUserData(completion.user),
      );
      return sessionResponse(c, {
        user: authView.sanitizeUser(completion.user),
        accessToken: completion.accessToken,
        refreshToken: completion.refreshToken,
        sessionId: completion.sessionId,
      });
    };

    if (!auth?.sessionId) {
      throw new FlareBaseError(401, 'An active session is required.', undefined, 'invalid-session');
    }
    const initiatingSessionId = auth.sessionId;
    const recoverSubmittedCompletion = (): Promise<RecoveredEmailLinkUpgrade | null> =>
      auth.isAnonymous
        ? recoverEmailLinkUpgrade(
            c.env,
            db,
            userId,
            initiatingSessionId,
            email,
            body.password,
          )
        : Promise.resolve(null);

    // A committed anonymous upgrade revokes the initiating sid. A retry with
    // that stale sid may recover only the exact bounded user/email/password
    // completion; every fresh mutation below still requires an active session.
    const completed = await recoverSubmittedCompletion();
    if (completed) return completionResponse(completed);

    try {
      if (!await isAuthSessionActive(
        c.env as unknown as Record<string, unknown>,
        userId,
        auth.sessionId,
      )) {
        const racedCompletion = await recoverSubmittedCompletion();
        if (racedCompletion) return completionResponse(racedCompletion);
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

    await ensureAuthActionAllowed(c, 'linkEmail', { userId, email });

    // Verify user exists and is anonymous
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (Number(user.isAnonymous) !== 1) {
      const racedCompletion = await recoverSubmittedCompletion();
      if (racedCompletion) return completionResponse(racedCompletion);
      throw new FlareBaseError(400, 'User is not anonymous.', undefined, 'invalid-input');
    }
    if (authView.isUserDisabled(user)) throw new FlareBaseError(403, 'Account is disabled.', undefined, 'account-disabled');

    const policyResult = await validatePassword(body.password, getPasswordPolicyConfig(c.env));
    if (!policyResult.valid) {
      throw new FlareBaseError(
        400,
        policyResult.errors[0],
        { password: { code: 'password_policy', message: policyResult.errors.join('; ') } },
        'password-policy',
      );
    }

    // Check email uniqueness in D1
    const existing = await db.lookupEmail(email) || await healEmailIndexFromCanonicalUser(db, email);
    if (existing) {
      const racedCompletion = await recoverSubmittedCompletion();
      if (racedCompletion) return completionResponse(racedCompletion);
      throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
    }

    const { sessionId, reservationId } = await deriveEmailLinkCompletionIds(userId, email);
    const passwordHash = await hashPassword(body.password);
    const passwordProof = await createEmailLinkPasswordProof(
      c.env,
      userId,
      initiatingSessionId,
      email,
      body.password,
    );
    const now = new Date();
    const nowIso = now.toISOString();
    const refreshToken = await signRefreshToken(
      { sub: userId, type: 'refresh', jti: sessionId },
      getUserSecret(c.env),
      getRefreshTokenTTL(c.env),
    );
    const replacementAccessToken = await generateAccessToken(
      c.env,
      { ...user, email, passwordHash, isAnonymous: 0 },
      undefined,
      sessionId,
    );
    const refreshTTLSeconds = parseDuration(getRefreshTokenTTL(c.env));
    const sessionExpiresAt = new Date(now.getTime() + refreshTTLSeconds * 1_000).toISOString();
    const completionExpiresAt = new Date(now.getTime() + EMAIL_LINK_COMPLETION_TTL_MS).toISOString();
    const encryptedCompletion = await encryptSecret(
      JSON.stringify({
        version: 1,
        userId,
        initiatingSessionId,
        email,
        sessionId,
        accessToken: replacementAccessToken,
        refreshToken,
      } satisfies EmailLinkUpgradeCompletionPayload),
      emailLinkCompletionEncryptionKey(getUserSecret(c.env)),
    );

    // Prepare all fallible cryptographic material before reserving the email so
    // a local hashing/signing/encryption failure cannot strand a pending owner.
    // Concurrent workers still use the same reservation authority and converge
    // on the single checkpoint/session winner committed below.
    try {
      await db.registerEmailPending(email, userId, reservationId);
    } catch (err) {
      const racedCompletion = await recoverSubmittedCompletion();
      if (racedCompletion) return completionResponse(racedCompletion);
      if (['EMAIL_ALREADY_REGISTERED', 'EMAIL_RESERVATION_CONFLICT'].includes((err as Error).message)) {
        throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
      }
      throw new FlareBaseError(500, 'Email linking failed.', undefined, 'internal-error');
    }

    try {
      await db.finalizeAnonymousEmailUpgrade({
        userId,
        initiatingSessionId,
        expectedAuthRevision: Number(user.authRevision ?? 0),
        email,
        previousEmail: typeof user.email === 'string' ? user.email : null,
        passwordHash,
        reservationId,
        passwordProof,
        encryptedCompletion,
        completionExpiresAt,
        replacementSession: {
          id: sessionId,
          userId,
          refreshToken,
          expiresAt: sessionExpiresAt,
          metadata: JSON.stringify({
            ip: getClientIP(c.env, c.req.raw),
            userAgent: (c.req.header('user-agent') || 'email-link').slice(0, 1_024),
            lastActiveAt: nowIso,
          }),
        },
      });
    } catch (err) {
      // Recover both a concurrent winner and an unknown commit outcome.
      const racedCompletion = await recoverSubmittedCompletion();
      if (racedCompletion) return completionResponse(racedCompletion);
      await db.deleteEmailPending(email, userId, reservationId).catch(() => {});
      if (err instanceof Error && err.message === 'EMAIL_UPGRADE_COMPLETION_CONFLICT') {
        throw new FlareBaseError(409, 'Anonymous account changed while linking email. Retry the link.', undefined, 'auth-state-changed');
      }
      throw new FlareBaseError(500, 'Email linking failed.', undefined, 'internal-error');
    }

    const recovered = await recoverSubmittedCompletion();
    if (!recovered) {
      throw new FlareBaseError(500, 'Email linking completed but its session checkpoint is missing.', undefined, 'internal-error');
    }
    return completionResponse(recovered);
  });

}
