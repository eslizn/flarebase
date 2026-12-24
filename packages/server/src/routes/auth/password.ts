import { getRateLimitCeiling, requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { counter, getLimit } from '../../middleware/rate-limit.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { generateId } from '../../lib/uuid.js';
import { hashPassword, isVerifiablePasswordHash, verifyPassword, needsRehash } from '../../lib/password.js';
import { validatePassword } from '../../lib/password-policy.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  executeAuthHook,
  getAnonymousAuthEnabled,
  getAuthDb,
  getClientIP,
  getMfaConfig,
  getPasswordPolicyConfig,
  healEmailIndexFromCanonicalUser,
  issueMfaTicket,
  parseAcceptLanguage,
  syncUserPublic,
} from './shared.js';

export function registerAuthPasswordRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Signup (D1 Control Plane) ───

  const signup = createRoute({
    operationId: 'authSignup',
    method: 'post',
    path: '/signup',
    tags: ['client'],
    summary: 'Sign up with email and password',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
        password: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      201: { description: 'User created', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Email already registered', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signup, async (c) => {
    const config = c.env ? parseConfig(c.env) : undefined;
    if (config?.auth?.emailAuth === false) {
      throw new FlareBaseError(403, 'Email/password authentication is disabled.', undefined, 'auth-method-disabled');
    }

    const ip = getClientIP(c.env, c.req.raw);

    // Layer 1: Software counter (config-driven)
    if (c.get('authRateLimitBypass') !== true) {
      const { requests, windowSec } = getLimit(config, 'authSignup');
      const counterKey = `authSignup:${ip}`;
      if (!counter.check(counterKey, requests, windowSec)) {
        throw new FlareBaseError(429, 'Too many signup attempts. Please try again later.', undefined, 'rate-limited');
      }

      // Layer 2: Binding ceiling
      const signupLimiter = getRateLimitCeiling(c.env, 'authSignup');
      if (signupLimiter) {
        if ((await signupLimiter.limit({ key: ip })).success !== true) {
          throw new FlareBaseError(429, 'Too many signup attempts. Please try again later.', undefined, 'rate-limited');
        }
      }
    }

    const body = await c.req.json<{ email: string; password: string; data?: Record<string, unknown> }>();
    if (!body.email || !body.password) {
      throw new FlareBaseError(400, 'Email and password are required.', undefined, 'invalid-input');
    }
    body.email = body.email.trim().toLowerCase(); //
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      throw new FlareBaseError(400, 'Invalid email format. Please provide a valid email address.', undefined, 'invalid-email');
    }
    if (body.password.length < 8) {
      throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
    }
    if (body.password.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }

    await ensureAuthActionAllowed(c, 'signUp', body as unknown as Record<string, unknown>);

    // Validate optional fields from body.data
    const displayName = body.data?.displayName ?? null;
    const avatarUrl = body.data?.avatarUrl ?? null;
    if (displayName !== null && typeof displayName === 'string' && displayName.length > 200) {
      throw new FlareBaseError(400, 'Display name must not exceed 200 characters.', undefined, 'display-name-too-long');
    }
    if (avatarUrl !== null && typeof avatarUrl === 'string' && avatarUrl.length > 2048) {
      throw new FlareBaseError(400, 'Avatar URL must not exceed 2048 characters.', undefined, 'invalid-input');
    }

    // Validate locale if provided
    const rawLocale = (body as Record<string, unknown>).locale as string | undefined;
    if (rawLocale && !/^[a-z]{2}(-[A-Z]{2})?$/.test(rawLocale)) {
      throw new FlareBaseError(400, 'Invalid locale format. Expected format: "en" or "en-US".', undefined, 'invalid-locale');
    }
    const locale = rawLocale ?? parseAcceptLanguage(c.req.header('accept-language')) ?? 'en';

    const userId = generateId();
    const db = getAuthDb(c);
    let emailReservationId: string | null = null;
    if (await db.lookupEmail(body.email) || await healEmailIndexFromCanonicalUser(db, body.email)) {
      throw new FlareBaseError(409, 'Email already registered.', undefined, 'email-already-exists');
    }

    // Create user directly in D1
    try {
      // Password policy validation
      const policyResult = await validatePassword(body.password, getPasswordPolicyConfig(c.env));
      if (!policyResult.valid) {
        throw new FlareBaseError(400, policyResult.errors[0], { password: { code: 'password_policy', message: policyResult.errors.join('; ') } }, 'password-policy');
      }

      // beforeSignUp hook — blocking, can cancel signup
      await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignUp', {
        id: userId,
        email: body.email,
        displayName,
        avatarUrl,
      }, { blocking: true, workerUrl: getWorkerUrl(c.req.url, c.env) });

      // Register pending in D1 email index
      try {
        emailReservationId = await db.registerEmailPending(body.email, userId);
      } catch (err) {
        if (['EMAIL_ALREADY_REGISTERED', 'EMAIL_RESERVATION_CONFLICT'].includes((err as Error).message)) {
          throw new FlareBaseError(409, 'Email already registered.', undefined, 'email-already-exists');
        }
        throw new FlareBaseError(500, 'Signup failed. Please try again.', undefined, 'internal-error');
      }

      const passwordHash = await hashPassword(body.password);

      await db.createUser({
        userId,
        email: body.email,
        passwordHash,
        displayName: displayName as string | null,
        avatarUrl: avatarUrl as string | null,
        emailVisibility: 'private',
        role: 'user',
        verified: false,
        locale,
      });

      // Create session + tokens
      const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

      // Confirm email in D1 index
      await db.confirmEmail(body.email, userId, emailReservationId!);

      // Sync to _users_public
      const user = await db.getUserById(userId);
      if (user) {
        syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(user));

        // afterSignUp hook — non-blocking
        requireRequestBackground(c).waitUntil(
          executeAuthHook(c.env, requireRequestBackground(c), 'afterSignUp', authView.sanitizeUser(user), { workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
        );

        return sessionResponse(c, {
          user: authView.sanitizeUser(user),
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          sessionId: session.sessionId,
        }, 201);
      }

      return sessionResponse(c, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        sessionId: session.sessionId,
      }, 201);
    } catch (err) {
      if (emailReservationId) {
        await db.deleteProvisionalUser(userId).catch(() => {});
      }
      if (err instanceof FlareBaseError) throw err;
      throw new FlareBaseError(500, 'Signup failed. Please try again.', undefined, 'internal-error');
    }
  });

  // ─── Signin (D1 Control Plane) ───

  // A syntactically valid native hash used only to spend the same PBKDF2 work
  // for absent, passwordless, or malformed-password accounts. It is not a hash
  // of any accepted credential and is never persisted.
  const SIGNIN_DUMMY_PASSWORD_HASH =
    'pbkdf2:sha256:100000:BwcHBwcHBwcHBwcHBwcHBw==:CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws=';
  const SIGNIN_DUMMY_USER_ID = '00000000-0000-0000-0000-000000000000';

  const signin = createRoute({
    operationId: 'authSignin',
    method: 'post',
    path: '/signin',
    tags: ['client'],
    summary: 'Sign in with email and password',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string(),
        password: z.string(),
      }).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Invalid credentials', content: { 'application/json': { schema: errorResponseSchema } } },
      429: { description: 'Too many requests', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signin, async (c) => {
    const config = c.env ? parseConfig(c.env) : undefined;
    if (config?.auth?.emailAuth === false) {
      throw new FlareBaseError(403, 'Email/password authentication is disabled.', undefined, 'auth-method-disabled');
    }

    const body = await c.req.json<{ email: string; password: string }>();
    if (!body.email || !body.password) {
      throw new FlareBaseError(400, 'Email and password are required.', undefined, 'invalid-input');
    }
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    }
    if (body.password.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }

    await ensureAuthActionAllowed(c, 'signIn', body as unknown as Record<string, unknown>);

    // Layer 1: Software counter (config-driven, email당)
    if (c.get('authRateLimitBypass') !== true) {
      const signinLimit = getLimit(config, 'authSignin');
      const signinKey = `authSignin:${body.email}`;
      if (!counter.check(signinKey, signinLimit.requests, signinLimit.windowSec)) {
        throw new FlareBaseError(429, 'Too many login attempts. Try again later.', undefined, 'rate-limited');
      }

      // Layer 2: Binding ceiling
      const signinLimiter = getRateLimitCeiling(c.env, 'authSignin');
      if (signinLimiter) {
        if ((await signinLimiter.limit({ key: body.email })).success !== true) {
          throw new FlareBaseError(429, 'Too many login attempts. Try again later.', undefined, 'rate-limited');
        }
      }
    }

    // Look up email → userId in D1
    const record = await getAuthDb(c).lookupEmail(body.email);
    const ip = getClientIP(c.env, c.req.raw);
    const db = getAuthDb(c);

    // Always perform one recognized password verification. Absent, deleted,
    // OAuth/passwordless, and malformed-hash records use the same PBKDF2 dummy
    // and the exact same public 401 response, preventing email enumeration.
    const lookedUpUser = await db.getUserById(
      record?.userId ?? SIGNIN_DUMMY_USER_ID,
    );
    // Ignore any pathological row at the synthetic ID unless the email index
    // independently resolved it. This query exists only to equalize D1 work.
    const user = record ? lookedUpUser : null;
    const storedPasswordHash = typeof user?.passwordHash === 'string'
      && isVerifiablePasswordHash(user.passwordHash)
      ? user.passwordHash
      : null;
    const valid = await verifyPassword(
      body.password,
      storedPasswordHash ?? SIGNIN_DUMMY_PASSWORD_HASH,
    );
    if (!record || !user || !storedPasswordHash || !valid) {
      throw new FlareBaseError(401, 'Invalid credentials.', undefined, 'invalid-credentials');
    }
    const userId = record.userId;

    // Disabled user check before spending PBKDF2 CPU / DB write on re-hash
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    // Lazy re-hash: if password uses non-native format (e.g. imported bcrypt), upgrade to PBKDF2
    if (needsRehash(storedPasswordHash)) {
      const newHash = await hashPassword(body.password);
      await db.updateUser(userId, { passwordHash: newHash });
    }

    // beforeSignIn hook — blocking, can reject signin
    await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignIn', authView.sanitizeUser(user), {
      blocking: true,
      workerUrl: getWorkerUrl(c.req.url, c.env),
      authMethod: 'password',
    });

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

    const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

    // afterSignIn hook — non-blocking
    requireRequestBackground(c).waitUntil(
      executeAuthHook(c.env, requireRequestBackground(c), 'afterSignIn', authView.sanitizeUser(user), {
        workerUrl: getWorkerUrl(c.req.url, c.env),
        authMethod: 'password',
      }).catch(() => {}),
    );

    return sessionResponse(c, {
      user: authView.sanitizeUser(user),
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

  // ─── Anonymous Signin (D1 Control Plane) ───

  const signinAnonymous = createRoute({
    operationId: 'authSigninAnonymous',
    method: 'post',
    path: '/signin/anonymous',
    tags: ['client'],
    summary: 'Sign in anonymously',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        captchaToken: z.string().optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      404: { description: 'Anonymous auth not enabled', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(signinAnonymous, async (c) => {
    if (!getAnonymousAuthEnabled(c.env)) {
      throw new FlareBaseError(404, 'Anonymous authentication is not enabled.', undefined, 'feature-not-enabled');
    }

    const rawBody = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    await ensureAuthActionAllowed(c, 'signInAnonymous', rawBody);

    const ip = getClientIP(c.env, c.req.raw);

    const userId = generateId();
    const db = getAuthDb(c);

    // Register in D1 _anon_index
    await db.registerAnonPending(userId);

    try {
      // Create anonymous user directly in D1
      await db.createAnonymousUser(userId);

      const session = await createSessionAndTokens(c.env, userId, ip, c.req.header('user-agent') || '');

      // Confirm in D1
      await db.confirmAnon(userId);

      const user = await db.getUserById(userId);
      if (user) {
        await syncUserPublic(c.env, requireRequestBackground(c), userId, authView.buildPublicUserData(user), true);

        return sessionResponse(c, {
          user: authView.sanitizeUser(user),
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          sessionId: session.sessionId,
        }, 201);
      }

      return sessionResponse(c, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        sessionId: session.sessionId,
      }, 201);
    } catch (err) {
      await db.deleteProvisionalUser(userId).catch(() => {});
      if (err instanceof FlareBaseError) throw err;
      throw new FlareBaseError(500, 'Anonymous signin failed.', undefined, 'internal-error');
    }
  });

}
