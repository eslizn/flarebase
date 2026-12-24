import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import {
  signAdminAccessToken,
  signAdminRefreshToken,
  TokenExpiredError,
  TokenInvalidError,
  verifyAdminRefreshTokenWithFallback,
} from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { generateId } from '../../lib/uuid.js';
import { validateKey, buildConstraintCtx, resolveServiceKeyCandidate } from '../../lib/service-key.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { counter, getLimit } from '../../middleware/rate-limit.js';
import { getTrustedClientIp } from '../../lib/client-ip.js';
import {
  adminSessionResponse,
  applyAdminAuthNoStore,
  assertAdminAuthTransportAllowed,
  clearAdminRefreshCookie,
  isAdminCookieAuthTransport,
  readAdminRefreshCookie,
} from '../../lib/admin-session-cookie.js';
import { getAuthDb } from './shared.js';

const ADMIN_ACCESS_TOKEN_TTL = '15m';
const ADMIN_REFRESH_TOKEN_TTL = '28d';

export function registerAdminAuthRoutes(adminRoute: RelaxedInstance<HonoEnv>): void {
  // ─────────────────────────────────────────────
  // 1. Auth Routes — No JWT required
  //    Admin accounts stored in D1
  // ─────────────────────────────────────────────

  // GET /admin/api/setup/status — check if admin setup is needed
  const adminSetupStatus = createRoute({
    operationId: 'adminSetupStatus',
    method: 'get',
    path: '/setup/status',
    tags: ['admin'],
    summary: 'Check if admin setup is needed',
    responses: {
      200: { description: 'Setup status', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  adminRoute.openapi(adminSetupStatus, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const needsSetup = !(await getAuthDb(c).adminExists());
    return c.json({
      needsSetup,
      publicSetupAllowed: needsSetup,
      setupMethod: needsSetup ? 'browser' : 'login',
    });
  });

  // POST /admin/api/setup — create the first admin account
  const adminSetup = createRoute({
    operationId: 'adminSetup',
    method: 'post',
    path: '/setup',
    tags: ['admin'],
    summary: 'Create the first admin account',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              email: z.string(),
              password: z.string(),
            }).passthrough(),
          },
        },
        required: true,
      },
    },
    responses: {
      201: { description: 'Admin created', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  adminRoute.openapi(adminSetup, async (c) => {
    assertAdminAuthTransportAllowed(c);
    await getAuthDb(c).ensureAuthSchema();

    const body = await c.req.json<{ email: string; password: string }>();
    if (!body.email || !body.password) throw new FlareBaseError(400, 'Email and password are required.', undefined, 'validation-failed');
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    if (body.password.length < 8) throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
    if (body.password.length > 256) throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');

    const adminSecret = c.env.JWT_ADMIN_SECRET;
    if (!adminSecret) throw new FlareBaseError(500, 'JWT_ADMIN_SECRET not configured.', undefined, 'internal-error');

    const config = c.env ? parseConfig(c.env) : undefined;
    const { requests, windowSec } = getLimit(config, 'authSignin');
    const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';
    if (!counter.check(`admin-setup-ip:${ip}`, requests, windowSec)) {
      throw new FlareBaseError(429, 'Too many setup attempts. Try again later.', undefined, 'rate-limited');
    }

    if (await getAuthDb(c).adminExists()) {
      throw new FlareBaseError(400, 'Admin account already exists. Use login instead.', undefined, 'already-exists');
    }

    const adminId = generateId();
    const passwordHash = await hashPassword(body.password);
    const created = await getAuthDb(c).createFirstAdmin(adminId, body.email, passwordHash);
    if (!created) {
      throw new FlareBaseError(400, 'Admin account already exists. Use login instead.', undefined, 'already-exists');
    }

    const sessionId = generateId();
    const accessToken = await signAdminAccessToken(
      { sub: adminId, sid: sessionId },
      adminSecret,
      ADMIN_ACCESS_TOKEN_TTL,
    );
    const refreshToken = await signAdminRefreshToken(
      { sub: adminId, sid: sessionId },
      adminSecret,
      ADMIN_REFRESH_TOKEN_TTL,
    );
    const expiresAt = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000).toISOString();
    await getAuthDb(c).createAdminSession(sessionId, adminId, refreshToken, expiresAt);

    return adminSessionResponse(c, {
      accessToken,
      refreshToken,
      admin: { id: adminId, email: body.email },
    }, 201);
  });

  // A syntactically valid PBKDF2 hash used only to spend the same verification
  // cost when an admin email is not found, equalizing login response timing.
  const ADMIN_LOGIN_DUMMY_HASH =
    'pbkdf2:sha256:100000:BwcHBwcHBwcHBwcHBwcHBw==:CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws=';

  // POST /admin/api/auth/login — admin login
  const adminLogin = createRoute({
    operationId: 'adminLogin',
    method: 'post',
    path: '/auth/login',
    tags: ['admin'],
    summary: 'Admin login',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              email: z.string(),
              password: z.string(),
            }).passthrough(),
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Login successful', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Invalid credentials', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  adminRoute.openapi(adminLogin, async (c) => {
    assertAdminAuthTransportAllowed(c);
    await getAuthDb(c).ensureAuthSchema();
    const body = await c.req.json<{ email: string; password: string }>();
    if (!body.email || !body.password) throw new FlareBaseError(400, 'Email and password are required.', undefined, 'validation-failed');
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');

    // Rate-limit admin login. The admin surface is mapped to the unlimited
    // `global` group by the rate-limit middleware, so without this the most
    // sensitive credential in the system could be brute-forced unthrottled.
    // Limit per source IP and per target email using the strict signin bucket.
    const config = c.env ? parseConfig(c.env) : undefined;
    const { requests, windowSec } = getLimit(config, 'authSignin');
    const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';
    for (const key of [`admin-login-ip:${ip}`, `admin-login-email:${body.email}`]) {
      if (!counter.check(key, requests, windowSec)) {
        throw new FlareBaseError(429, 'Too many login attempts. Try again later.', undefined, 'rate-limited');
      }
    }

    const admin = await getAuthDb(c).getAdminByEmail(body.email);
    // Always run a password verification — against a dummy hash when the admin
    // does not exist — so the response time does not reveal whether an email is
    // registered (login email enumeration).
    const valid = admin
      ? await verifyPassword(body.password, admin.passwordHash)
      : (await verifyPassword(body.password, ADMIN_LOGIN_DUMMY_HASH), false);
    if (!admin || !valid) throw new FlareBaseError(401, 'Invalid credentials.', undefined, 'invalid-credentials');

    const adminSecret = c.env.JWT_ADMIN_SECRET;
    if (!adminSecret) throw new FlareBaseError(500, 'JWT_ADMIN_SECRET not configured.', undefined, 'internal-error');

    const sessionId = generateId();
    const accessToken = await signAdminAccessToken(
      { sub: admin.id, sid: sessionId },
      adminSecret,
      ADMIN_ACCESS_TOKEN_TTL,
    );
    const refreshToken = await signAdminRefreshToken(
      { sub: admin.id, sid: sessionId },
      adminSecret,
      ADMIN_REFRESH_TOKEN_TTL,
    );
    const expiresAt = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000).toISOString();
    await getAuthDb(c).createAdminSession(sessionId, admin.id, refreshToken, expiresAt);

    return adminSessionResponse(c, {
      accessToken,
      refreshToken,
      admin: { id: admin.id, email: admin.email },
    });
  });

  // POST /admin/api/auth/refresh — rotate admin token
  const adminRefresh = createRoute({
    operationId: 'adminRefresh',
    method: 'post',
    path: '/auth/refresh',
    tags: ['admin'],
    summary: 'Rotate admin token',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              refreshToken: z.string().optional(),
            }).passthrough(),
          },
        },
        required: false,
      },
    },
    responses: {
      200: { description: 'Token rotated', content: { 'application/json': { schema: jsonResponseSchema } } },
      401: { description: 'Invalid token', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Token was already rotated by another request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  adminRoute.openapi(adminRefresh, async (c) => {
    assertAdminAuthTransportAllowed(c);
    applyAdminAuthNoStore(c);
    await getAuthDb(c).ensureAuthSchema();
    const body = await c.req.json<{ refreshToken?: string }>()
      .catch((): { refreshToken?: string } => ({}));
    const refreshToken = isAdminCookieAuthTransport(c)
      ? readAdminRefreshCookie(c)
      : body.refreshToken;
    if (!refreshToken) {
      if (isAdminCookieAuthTransport(c)) {
        clearAdminRefreshCookie(c);
        throw new FlareBaseError(401, 'Admin refresh cookie is missing.', undefined, 'invalid-refresh-token');
      }
      throw new FlareBaseError(400, 'Refresh token is required.', undefined, 'validation-failed');
    }

    const adminSecret = c.env.JWT_ADMIN_SECRET;
    if (!adminSecret) throw new FlareBaseError(500, 'JWT_ADMIN_SECRET not configured.', undefined, 'internal-error');

    let tokenPayload: { sub: string; sid?: unknown };
    try {
      tokenPayload = await verifyAdminRefreshTokenWithFallback(
        refreshToken,
        adminSecret,
        c.env.JWT_ADMIN_SECRET_OLD,
        c.env.JWT_ADMIN_SECRET_OLD_AT,
      ) as { sub: string; sid?: unknown };
    } catch (err) {
      if (err instanceof TokenExpiredError || err instanceof TokenInvalidError) {
        if (isAdminCookieAuthTransport(c)) clearAdminRefreshCookie(c);
        throw new FlareBaseError(401, 'Invalid or expired refresh token.', undefined, 'invalid-refresh-token');
      }
      throw err;
    }

    const session = await getAuthDb(c).getAdminSession(refreshToken);
    if (!session) {
      const activeSession = typeof tokenPayload.sid === 'string'
        ? await getAuthDb(c).getAdminSessionById(tokenPayload.sid)
        : null;
      if (activeSession?.adminId === tokenPayload.sub) {
        // A concurrent request already rotated this valid session. Do not emit
        // an expiring Set-Cookie that could arrive after the winner's cookie.
        throw new FlareBaseError(
          409,
          'Admin refresh token was already rotated by another request.',
          undefined,
          'refresh-token-reused',
        );
      }
      if (isAdminCookieAuthTransport(c)) clearAdminRefreshCookie(c);
      throw new FlareBaseError(401, 'Invalid or expired refresh token.', undefined, 'invalid-refresh-token');
    }
    if (session.adminId !== tokenPayload.sub) {
      if (isAdminCookieAuthTransport(c)) clearAdminRefreshCookie(c);
      throw new FlareBaseError(401, 'Invalid or expired refresh token.', undefined, 'invalid-refresh-token');
    }
    if (tokenPayload.sid !== undefined && tokenPayload.sid !== session.id) {
      if (isAdminCookieAuthTransport(c)) clearAdminRefreshCookie(c);
      throw new FlareBaseError(401, 'Refresh token session binding is invalid.', undefined, 'invalid-refresh-token');
    }

    const admin = await getAuthDb(c).getAdminById(session.adminId);
    if (!admin) {
      if (isAdminCookieAuthTransport(c)) clearAdminRefreshCookie(c);
      throw new FlareBaseError(401, 'Admin not found.', undefined, 'user-not-found');
    }

    // Keep the stable session ID and atomically compare-and-swap the rotating
    // credential. Exactly one concurrent refresh can consume the current token.
    const newAccessToken = await signAdminAccessToken(
      { sub: admin.id, sid: session.id },
      adminSecret,
      ADMIN_ACCESS_TOKEN_TTL,
    );
    const newRefreshToken = await signAdminRefreshToken(
      { sub: admin.id, sid: session.id },
      adminSecret,
      ADMIN_REFRESH_TOKEN_TTL,
    );
    const rotated = await getAuthDb(c).rotateAdminSession(
      session.id,
      refreshToken,
      newRefreshToken,
      new Date(Date.now() + 28 * 24 * 60 * 60 * 1000).toISOString(),
    );
    if (!rotated) {
      const activeSession = await getAuthDb(c).getAdminSessionById(session.id);
      if (activeSession?.adminId === session.adminId) {
        // The backing session remains authoritative and another refresh won.
        // Preserve its cookie regardless of response arrival order.
        throw new FlareBaseError(
          409,
          'Admin refresh token was already rotated by another request.',
          undefined,
          'refresh-token-reused',
        );
      }
      if (isAdminCookieAuthTransport(c)) clearAdminRefreshCookie(c);
      throw new FlareBaseError(
        401,
        'Admin refresh session was revoked.',
        undefined,
        'refresh-token-reused',
      );
    }

    return adminSessionResponse(c, {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      admin: { id: admin.id, email: admin.email },
    });
  });

  // POST /admin/api/auth/logout — revoke the current admin refresh session
  const adminLogout = createRoute({
    operationId: 'adminLogout',
    method: 'post',
    path: '/auth/logout',
    tags: ['admin'],
    summary: 'End the current admin session',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              refreshToken: z.string().optional(),
            }).passthrough(),
          },
        },
        required: false,
      },
    },
    responses: {
      200: { description: 'Session ended', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  adminRoute.openapi(adminLogout, async (c) => {
    assertAdminAuthTransportAllowed(c);
    applyAdminAuthNoStore(c);
    await getAuthDb(c).ensureAuthSchema();
    const body = await c.req.json<{ refreshToken?: string }>()
      .catch((): { refreshToken?: string } => ({}));
    const cookieTransport = isAdminCookieAuthTransport(c);
    const refreshToken = cookieTransport
      ? readAdminRefreshCookie(c)
      : body.refreshToken;
    if (!refreshToken && !cookieTransport) {
      throw new FlareBaseError(400, 'Refresh token is required.', undefined, 'validation-failed');
    }

    try {
      if (refreshToken) {
        let boundSessionId: string | null = null;
        try {
          const payload = await verifyAdminRefreshTokenWithFallback(
            refreshToken,
            c.env.JWT_ADMIN_SECRET ?? '',
            c.env.JWT_ADMIN_SECRET_OLD,
            c.env.JWT_ADMIN_SECRET_OLD_AT,
          );
          boundSessionId = typeof payload.sid === 'string' ? payload.sid : null;
        } catch {
          // Invalid credentials are treated as an already-ended idempotent
          // logout. The negotiated browser cookie is still expired below.
        }

        if (boundSessionId) {
          // Delete by the signed stable session ID. If a concurrent refresh won
          // first, this removes its rotated row; if logout won first, the CAS
          // refresh fails and cannot resurrect the session.
          await getAuthDb(c).deleteAdminSession(boundSessionId);
        } else {
          const session = await getAuthDb(c).getAdminSession(refreshToken);
          if (session) await getAuthDb(c).deleteAdminSession(session.id);
        }
      }
    } finally {
      if (cookieTransport) clearAdminRefreshCookie(c);
    }

    return c.json({ ok: true });
  });

  // ─────────────────────────────────────────────
  // 2. Internal Route — Service Key required
  // ─────────────────────────────────────────────

  // POST /admin/api/internal/reset-password — CLI reset-password endpoint
  const adminResetPassword = createRoute({
    operationId: 'adminResetPassword',
    method: 'post',
    path: '/internal/reset-password',
    tags: ['admin'],
    summary: 'Reset admin password (Service Key required)',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              email: z.string(),
              newPassword: z.string(),
            }).passthrough(),
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Password reset', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  adminRoute.openapi(adminResetPassword, async (c) => {
    const config = parseConfig(c.env);
    const provided = resolveServiceKeyCandidate(c.req);
    const { result } = validateKey(provided, 'admin:admins:*:write', config, c.env, undefined, buildConstraintCtx(c.env, c.req));
    if (result === 'missing') {
      throw new FlareBaseError(403, 'Service Key required for admin operations.', undefined, 'forbidden');
    }
    if (result === 'invalid') {
      throw new FlareBaseError(401, 'Invalid or missing Service Key.', undefined, 'unauthenticated');
    }

    await getAuthDb(c).ensureAuthSchema();
    const body = await c.req.json<{ email: string; newPassword: string }>();
    if (!body.email || !body.newPassword) throw new FlareBaseError(400, 'Email and newPassword are required.', undefined, 'validation-failed');
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    if (body.newPassword.length < 8) throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
    if (body.newPassword.length > 256) throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');

    const admin = await getAuthDb(c).getAdminByEmail(body.email);
    if (!admin) throw new FlareBaseError(404, 'Admin not found.', undefined, 'user-not-found');

    const newHash = await hashPassword(body.newPassword);
    await getAuthDb(c).updateAdminPassword(admin.id, newHash);

    return c.json({ ok: true, message: 'Admin password reset successfully.' });
  });
}
