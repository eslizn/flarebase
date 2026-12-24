import { getInternalKv, requireInternalKv, getAnalytics, getPushSender, getRequestBackground, requireRequestBackground } from '../lib/worker-bindings.js';
import {
  FCM_SEND_CONCURRENCY,
  KV_READ_CONCURRENCY,
  mapSettledWithConcurrency,
  mapWithConcurrency,
} from '../lib/concurrency.js';
/**
 * Admin Dashboard routes — M12
 *
 * Two sections:
 *  1. Auth routes (no JWT required): setup status, setup, login, refresh
 *  2. Internal route (Service Key required): reset-password
 *  3. Admin API routes (Admin JWT required): tables, users, storage, schema, logs, monitoring
 *
 * Admin accounts are managed in the primary D1 database.
 */
import { evaluatePrimaryTableRule } from '../lib/primary-table-rules.js';
import { jwtVerify } from 'jose';
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '../types.js';
import { hasStorageBody, type StorageListOptions } from '../lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../lib/worker-storage.js';
import { createD1TableStorage } from '../lib/cloudflare/database/d1-database.js';
import { FlareBaseError, getTableAccess, resolveAdminExtensions, resolveAdminI18n, resolveAdminMenu, resolveDatabaseTables, type AuthContext } from '@flarebase/shared';
import {
  assertMenuTableAccess,
  executeAdminMenuAction,
  executeAdminMenuCrud,
} from '../lib/admin-menu-runtime.js';
import {
  parseDuration as parseAuthDuration,
  signAdminAccessToken,
  signAdminRefreshToken,
  TokenExpiredError,
  TokenInvalidError,
  verifyAdminRefreshTokenWithFallback,
} from '../lib/jwt.js';
import { getRegisteredFunctions, getRegistryName } from '../lib/functions.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { generateId } from '../lib/uuid.js';
import { validateKey, resolveAdminDataScope, buildConstraintCtx, extractBearerToken, resolveServiceKeyCandidate } from '../lib/service-key.js';
import { handleRouteError } from '../lib/errors.js';
import { parseBaseConfig, parseConfig } from '../lib/runtime-config.js';
import { mayReturnAuthDebugSecret } from '../lib/auth-debug.js';
import {
  deleteRuntimeSettings,
  getCachedRuntimeSettings,
  hydrateRuntimeSettings,
  runtimeSettingsMiddleware,
  saveRuntimeSetting,
  type RuntimeCaptchaSettingsData,
  type RuntimeEmailProviderSettingsData,
  type RuntimeEmailTemplatesSettingsData,
  type RuntimeOAuthSettingsData,
  type RuntimePushSettingsData,
  type RuntimeSmsSettingsData,
} from '../lib/runtime-settings.js';
import {
  handlePrimaryD1Table,
  importPrimaryD1Records,
} from '../lib/d1-handler.js';
import { PRIMARY_BATCH_MAX_BODY_BYTES } from '../lib/primary-batch-contract.js';
import { parsePagination } from '../lib/pagination.js';
import {
  zodDefaultHook,
  jsonResponseSchema,
  errorResponseSchema,
} from '../lib/schemas.js';
import * as authView from '../lib/auth-view.js';
import { resolveAuthDb, type AuthDb } from '../lib/auth-db.js';
import { getPublicProfileWithCache } from './users.js';
import { INTERNAL_STORAGE_NAMESPACE } from '../lib/signed-upload-grants.js';
import { createSignedToken, parseDuration, validateStorageKey } from './storage.js';
import {
  applyStorageContentSecurityHeaders,
  normalizeStorageContentType,
} from '../lib/storage-content-security.js';
import { resolvePublicRequestOrigin } from '../lib/public-origin.js';
import { getPushLogs } from '../lib/push-token.js';
import { clearFcmAccessTokenCache } from '../lib/cloudflare/push-provider.js';
import { RATE_LIMIT_DEFAULTS, counter, getLimit } from '../middleware/rate-limit.js';
import { getTrustedClientIp } from '../lib/client-ip.js';
import {
  createManagedAdminUser,
  deleteManagedAdminUser,
  normalizeAdminUserUpdates,
  updateManagedAdminUser,
} from '../lib/admin-user-management.js';
import { DATABASE_LIVE_HUB_DO_NAME } from '../lib/database-live-emitter.js';
import { fetchRoomMonitoringStatsFromKv } from '../lib/room-monitoring.js';
import {
  adminSessionResponse,
  applyAdminAuthNoStore,
  assertAdminAuthTransportAllowed,
  clearAdminRefreshCookie,
  isAdminCookieAuthTransport,
  readAdminRefreshCookie,
} from '../lib/admin-session-cookie.js';
import { resolveAdminJwtAuthority } from '../lib/admin-auth-authority.js';
import { dispatchAdminPasswordResetEmail } from './auth.js';

const BUILT_IN_RATE_LIMIT_GROUPS = [
  'global',
  'db',
  'storage',
  'functions',
  'auth',
  'authSignin',
  'authSignup',
  'events',
] as const;

const ADMIN_ACCESS_TOKEN_TTL = '15m';
const ADMIN_REFRESH_TOKEN_TTL = '28d';

interface MonitoringStats {
  subsystem?: string;
  activeConnections: number;
  authenticatedConnections?: number;
  channels: number;
  channelDetails?: Array<{ channel: string; subscribers: number }>;
}

function emptyMonitoringStats(): MonitoringStats {
  return {
    activeConnections: 0,
    authenticatedConnections: 0,
    channels: 0,
    channelDetails: [],
  };
}

async function fetchMonitoringStatsFromActor(
  actor: DurableObjectNamespace | undefined,
  hubName: string,
): Promise<MonitoringStats> {
  if (!actor) return emptyMonitoringStats();

  try {
    const stub = actor.get(actor.idFromName(hubName));
    const resp = await stub.fetch(new Request('http://internal/internal/stats', {
      headers: { 'X-DO-Name': hubName },
    }));
    if (!resp.ok) return emptyMonitoringStats();
    const stats = await resp.json() as MonitoringStats;
    return {
      ...emptyMonitoringStats(),
      ...stats,
      channelDetails: Array.isArray(stats.channelDetails) ? stats.channelDetails : [],
    };
  } catch {
    return emptyMonitoringStats();
  }
}

async function fetchUnifiedMonitoringStats(env: Env): Promise<MonitoringStats & {
  databaseLive: MonitoringStats;
  rooms: MonitoringStats;
}> {
  const [databaseLive, rooms] = await Promise.all([
    fetchMonitoringStatsFromActor(env.DATABASE_LIVE, DATABASE_LIVE_HUB_DO_NAME),
    fetchRoomMonitoringStatsFromKv(getInternalKv(env)),
  ]);

  const channelDetails = [
    ...(databaseLive.channelDetails ?? []),
    ...(rooms.channelDetails ?? []),
  ].sort((a, b) => b.subscribers - a.subscribers);

  return {
    activeConnections: databaseLive.activeConnections + rooms.activeConnections,
    authenticatedConnections:
      (databaseLive.authenticatedConnections ?? 0) + (rooms.authenticatedConnections ?? 0),
    channels: new Set(channelDetails.map((detail) => detail.channel)).size,
    channelDetails,
    databaseLive,
    rooms,
  };
}

async function fetchRecentLogsFromDo(
  env: Env,
  options: {
    limit: number;
    level?: string;
    pathFilter?: string;
    category?: string;
  },
): Promise<Array<Record<string, unknown>> | null> {
  if (!env.LOGS) return null;

  try {
    const logsId = env.LOGS.idFromName('logs:main');
    const logsDO = env.LOGS.get(logsId);
    const params = new URLSearchParams({
      limit: String(Math.max(1, Math.min(options.limit, 200))),
    });

    if (options.level) params.set('level', options.level);
    if (options.pathFilter) params.set('path', options.pathFilter);
    if (options.category) params.set('category', options.category);

    const resp = await logsDO.fetch(
      new Request(`http://internal/internal/logs/recent?${params.toString()}`),
    );
    if (!resp.ok) return [];

    const data = await resp.json<{ logs?: Array<Record<string, unknown>> }>();
    return data.logs ?? [];
  } catch {
    return [];
  }
}

function getLogStatusCode(log: Record<string, unknown>): number {
  const status = log.status;
  if (typeof status === 'number') return status;
  if (typeof status === 'string') {
    const parsed = Number.parseInt(status, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function matchesLogLevel(status: number, level: string): boolean {
  const normalized = level.toLowerCase();
  if (normalized === 'error') return status >= 500;
  if (normalized === 'warn') return (status >= 300 && status < 500 && status !== 304);
  if (normalized === 'info') return (status >= 200 && status < 300) || status === 304;
  return true;
}

const DEFAULT_RATE_LIMIT_BINDING = {
  limit: 10_000_000,
  period: 60 as const,
};

function normalizeOptionalRole(role: unknown): string | undefined {
  if (role === undefined) {
    return undefined;
  }
  if (typeof role !== 'string') {
    throw new FlareBaseError(400, 'Role must be a non-empty string.', undefined, 'validation-failed');
  }
  const normalized = role.trim();
  if (!normalized) {
    throw new FlareBaseError(400, 'Role must be a non-empty string.', undefined, 'validation-failed');
  }
  if (normalized.length > 100) {
    throw new FlareBaseError(400, 'Role must not exceed 100 characters.', undefined, 'validation-failed');
  }
  return normalized;
}

function buildRateLimitSummary(config: ReturnType<typeof parseConfig>) {
  const configured = config.rateLimiting ?? {};
  const entries: Array<{
    group: string;
    requests: number;
    window: string;
    binding: {
      enabled: boolean;
      limit?: number;
      period?: number;
      source: 'default' | 'override' | 'disabled' | 'custom';
    } | null;
  }> = [];
  const seen = new Set<string>();
  const formatWindow = (window: string | number | undefined, fallbackSec: number) => {
    if (typeof window === 'number') return `${window}s`;
    return window ?? `${fallbackSec}s`;
  };

  for (const group of BUILT_IN_RATE_LIMIT_GROUPS) {
    const groupConfig = configured[group];
    const fallback = RATE_LIMIT_DEFAULTS[group] ?? RATE_LIMIT_DEFAULTS.global;
    const bindingConfig = groupConfig?.binding;

    entries.push({
      group,
      requests: groupConfig?.requests ?? fallback.requests,
      window: formatWindow(groupConfig?.window, fallback.windowSec),
      binding: bindingConfig?.enabled === false
        ? { enabled: false, source: 'disabled' }
        : {
            enabled: true,
            limit: bindingConfig?.limit ?? DEFAULT_RATE_LIMIT_BINDING.limit,
            period: bindingConfig?.period ?? DEFAULT_RATE_LIMIT_BINDING.period,
            source: bindingConfig ? 'override' : 'default',
          },
    });
    seen.add(group);
  }

  for (const [group, groupConfig] of Object.entries(configured)) {
    if (seen.has(group) || !groupConfig) continue;
    const bindingConfig = groupConfig.binding;

    entries.push({
      group,
      requests: groupConfig.requests,
      window: formatWindow(groupConfig.window, RATE_LIMIT_DEFAULTS.global.windowSec),
      binding: bindingConfig
        ? (
            bindingConfig.enabled === false
              ? { enabled: false, source: 'disabled' as const }
              : {
                  enabled: true,
                  limit: bindingConfig.limit,
                  period: bindingConfig.period ?? DEFAULT_RATE_LIMIT_BINDING.period,
                  source: 'custom' as const,
                }
          )
        : null,
    });
  }

  return entries;
}


/** Resolve AuthDb from Hono context. Defaults to D1 (DB binding). */
function getAuthDb(c: { env: Env }): AuthDb {
  return resolveAuthDb(c.env as unknown as Record<string, unknown>);
}

export const adminRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

// Error handler
adminRoute.onError((err, c) => handleRouteError(err, c, {
  logLabel: 'Admin Dashboard unhandled error:',
  fallbackMessage: 'Admin dashboard request failed unexpectedly. Check the worker logs for the original exception.',
}));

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

// ─────────────────────────────────────────────
// 3. Admin API Routes — Admin JWT required
// ─────────────────────────────────────────────

// Sub-app for JWT-protected routes
const api = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });
api.use('*', runtimeSettingsMiddleware);

// Admin JWT or Service Key middleware — verifies Admin JWT with separate signing key,
// OR accepts a Service Key with domain scope for programmatic/server admin access
api.use('*', async (c, next) => {
  const config = parseConfig(c.env);

  // 1. Try service key first (allows admin SDK to access /admin/api/data/*)
  const explicitServiceKey =
    c.req.header('X-FlareBase-Service-Key') ??
    c.req.header('x-flarebase-service-key') ??
    c.req.raw.headers.get('X-FlareBase-Service-Key') ??
    c.req.raw.headers.get('x-flarebase-service-key');
  const provided = explicitServiceKey ?? resolveServiceKeyCandidate(c.req, extractBearerToken(c.req));

  if (provided !== undefined) {
    const requiredScope = resolveAdminDataScope(new URL(c.req.url).pathname, c.req.method);
    const { result } = validateKey(provided, requiredScope, config, c.env, undefined, buildConstraintCtx(c.env, c.req));
    if (result === 'valid') {
      // Valid service key — allow access
      await next();
      return;
    }

    // 2. Try Admin JWT
    const authHeader = c.req.header('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      const secret = c.env.JWT_ADMIN_SECRET;
      if (secret) {
        const adminId = await resolveAdminJwtAuthority(getAuthDb(c), {
          token,
          secret,
          oldSecret: c.env.JWT_ADMIN_SECRET_OLD,
          oldSecretRotatedAt: c.env.JWT_ADMIN_SECRET_OLD_AT,
        });
        if (adminId) {
          c.set('adminId' as never, adminId);
          await next();
          return;
        }
      }
    }
  }

  throw new FlareBaseError(401, 'Admin authentication required. Provide Admin JWT or Service Key.', undefined, 'unauthenticated');
});

// ─── Tables API ───

function assertFlatAdminQuery(url: string): void {
  const query = new URL(url).searchParams;
  for (const selector of ['instance', 'dbKey', 'instanceId', 'namespace']) {
    if (query.has(selector)) {
      throw new FlareBaseError(400, `The '${selector}' parameter has been removed. This API uses the primary database.`);
    }
  }
}

function adminD1Record(
  c: Parameters<typeof handlePrimaryD1Table>[0],
  operation: Parameters<typeof handlePrimaryD1Table>[2],
): Promise<Response> {
  assertFlatAdminQuery(c.req.url);
  // The admin sub-app already checked administrative authority. This is not a
  // public table Service Key lookup and cannot be enabled by a request header.
  c.set('isInternalRequest' as never, true);
  return handlePrimaryD1Table(c, c.req.param('name')!, operation);
}

// GET /admin/api/data/tables — list all tables from config
const adminListTables = createRoute({
  operationId: 'adminListTables',
  method: 'get',
  path: '/tables',
  tags: ['admin'],
  summary: 'List all tables from config',
  responses: {
    400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
    200: { description: 'Tables list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminListTables, (c) => {
  assertFlatAdminQuery(c.req.url);
  const tables = resolveDatabaseTables(parseConfig(c.env));
  return c.json({ tables: Object.entries(tables).map(([name, table]) => ({
    name,
    fieldCount: Object.keys(table.schema ?? {}).length,
    storage: table.storage ?? 'd1',
  })) });
});

// GET /admin/api/data/tables/:name/records — list records with pagination (#133 §32)
const adminGetTableRecords = createRoute({
  operationId: 'adminGetTableRecords',
  method: 'get',
  path: '/tables/{name}/records',
  tags: ['admin'],
  summary: 'List table records with pagination',
  request: {
    params: z.object({ name: z.string() }),
    query: z.object({ search: z.string().optional().openapi({ description: 'Optional search term' }) }),
  },
  responses: {
    404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
    400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
    200: { description: 'Records list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetTableRecords, (c) => {
  const tableName = c.req.param('name')!;
  return executeAdminMenuCrud(
    c,
    tableName,
    'list',
    (ctxOverride) => adminD1Record(ctxOverride, {
      kind: ctxOverride.req.query('search') === undefined ? 'list' : 'search',
    }),
  );
});

// POST /admin/api/data/tables/:name/records — create record (#133 §32)
// Admin requests are already authenticated — bypass row-level rules via X-Is-Service-Key.
const adminCreateTableRecord = createRoute({
  operationId: 'adminCreateTableRecord',
  method: 'post',
  path: '/tables/{name}/records',
  tags: ['admin'],
  summary: 'Create a table record',
  request: {
    params: z.object({ name: z.string() }),
    body: {
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
      required: true,
    },
  },
  responses: {
    404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
    400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Operation disabled for this admin menu', content: { 'application/json': { schema: errorResponseSchema } } },
    201: { description: 'Record created', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminCreateTableRecord, (c) => {
  const tableName = c.req.param('name')!;
  return executeAdminMenuCrud(
    c,
    tableName,
    'create',
    (ctxOverride) => adminD1Record(ctxOverride, { kind: 'insert' }),
  );
});

// PUT /admin/api/data/tables/:name/records/:id — update record (#133 §32)
// An admin PUT updates only the fields provided in the request.
const adminUpdateTableRecord = createRoute({
  operationId: 'adminUpdateTableRecord',
  method: 'put',
  path: '/tables/{name}/records/{id}',
  tags: ['admin'],
  summary: 'Update a table record',
  request: {
    params: z.object({ name: z.string(), id: z.string() }),
    body: {
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
      required: true,
    },
  },
  responses: {
    404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
    400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Operation disabled for this admin menu', content: { 'application/json': { schema: errorResponseSchema } } },
    200: { description: 'Record updated', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminUpdateTableRecord, (c) => {
  const tableName = c.req.param('name')!;
  const id = c.req.param('id')!;
  return executeAdminMenuCrud(
    c,
    tableName,
    'update',
    (ctxOverride) => adminD1Record(ctxOverride, { kind: 'update', id }),
  );
});

// DELETE /admin/api/data/tables/:name/records/:id — delete record (#133 §32)
const adminDeleteTableRecord = createRoute({
  operationId: 'adminDeleteTableRecord',
  method: 'delete',
  path: '/tables/{name}/records/{id}',
  tags: ['admin'],
  summary: 'Delete a table record',
  request: {
    params: z.object({ name: z.string(), id: z.string() }),
  },
  responses: {
    404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
    400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Operation disabled for this admin menu', content: { 'application/json': { schema: errorResponseSchema } } },
    200: { description: 'Record deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminDeleteTableRecord, (c) => {
  const tableName = c.req.param('name')!;
  const id = c.req.param('id')!;
  return executeAdminMenuCrud(
    c,
    tableName,
    'delete',
    (ctxOverride) => adminD1Record(ctxOverride, { kind: 'delete', id }),
  );
});

// POST /admin/api/data/menu/:menuId/actions/:actionId — execute a configured admin menu action
const adminExecuteMenuAction = createRoute({
  operationId: 'adminExecuteMenuAction',
  method: 'post',
  path: '/menu/{menuId}/actions/{actionId}',
  tags: ['admin'],
  summary: 'Execute a configured admin menu action',
  request: {
    params: z.object({ menuId: z.string(), actionId: z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            ids: z.array(z.string()).max(100).optional(),
            input: z.record(z.string(), z.unknown()).optional(),
          }).strict(),
        },
      },
      required: true,
    },
  },
  responses: {
    200: { description: 'Action executed', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Invalid action input or scope', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Menu item, action, or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminExecuteMenuAction, async (c) => {
  const menuId = c.req.param('menuId')!;
  const actionId = c.req.param('actionId')!;
  const body = await c.req.json<{ ids?: string[]; input?: Record<string, unknown> }>();
  return await executeAdminMenuAction(c, menuId, actionId, body);
});

// ─── Users API ───

// GET /admin/api/data/users — list users via D1 index
const adminListUsers = createRoute({
  operationId: 'adminListUsers',
  method: 'get',
  path: '/users',
  tags: ['admin'],
  summary: 'List users via D1 index',
  responses: {
    200: { description: 'Users list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminListUsers, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const { limit, offset } = parsePagination(c.req.query('limit'), c.req.query('cursor'));
  const emailQuery = c.req.query('email') || '';

  let result;
  if (emailQuery) {
    result = await getAuthDb(c).searchUserMappingsByEmail(emailQuery, limit, offset);
  } else {
    result = await getAuthDb(c).listUserMappings(limit, offset);
  }
  const { mappings, total } = result;

  if (mappings.length === 0) return c.json({ users: [], cursor: null, total: 0 });

  // Fetch full user details from D1 directly
  const userIds = mappings.map(m => m.userId);
  const users = await getAuthDb(c).batchGetUsers(userIds);
  const usersById = new Map(users.map((user) => [String(user.id ?? ''), user]));
  const sanitized = userIds
    .map((userId) => usersById.get(userId))
    .filter((user): user is Record<string, unknown> => !!user)
    .map((user) => authView.sanitizeUser(user, { includeAppMetadata: true }));

  const hasMore = total > offset + limit;
  return c.json({ users: sanitized, cursor: hasMore ? String(offset + limit) : null, total });
});

// GET /admin/api/data/users/:id — fetch a single user's auth info
const adminGetUser = createRoute({
  operationId: 'adminGetUser',
  method: 'get',
  path: '/users/{id}',
  tags: ['admin'],
  summary: 'Fetch a single user by ID',
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: { description: 'User data', content: { 'application/json': { schema: jsonResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminGetUser, async (c) => {
  const userId = c.req.param('id')!;
  const user = await getAuthDb(c).getUserById(userId);
  if (!user) return c.json({ code: 404, message: 'User not found.' }, 404);
  return c.json({ user: authView.sanitizeUser(user, { includeAppMetadata: true }) });
});

// PUT /admin/api/data/users/:id — update user status/role
const adminUpdateUser = createRoute({
  operationId: 'adminUpdateUser',
  method: 'put',
  path: '/users/{id}',
  tags: ['admin'],
  summary: 'Update user status or role',
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
      required: true,
    },
  },
  responses: {
    200: { description: 'User updated', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminUpdateUser, async (c) => {
  const userId = c.req.param('id')!;
  const body = await c.req.json() as Record<string, unknown>;
  const normalized = await normalizeAdminUserUpdates(body);
  const user = await updateManagedAdminUser(getAuthDb(c), userId, normalized as Record<string, unknown>, {
    executionCtx: requireRequestBackground(c),
    kv: getInternalKv(c.env),
  });
  if (!user) return c.json({ code: 404, message: 'User not found.' }, 404);
  return c.json({ user: authView.sanitizeUser(user, { includeAppMetadata: true }) });
});

// GET /admin/api/data/users/:id/profile — fetch any user profile with 3-tier cache
const adminGetUserProfile = createRoute({
  operationId: 'adminGetUserProfile',
  method: 'get',
  path: '/users/{id}/profile',
  tags: ['admin'],
  summary: 'Fetch user profile with cache',
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: { description: 'User profile', content: { 'application/json': { schema: jsonResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminGetUserProfile, async (c) => {
  const userId = c.req.param('id');
  if (!userId) {
    throw new FlareBaseError(400, 'User ID is required.', undefined, 'validation-failed');
  }

  const profile = await getPublicProfileWithCache(userId, c.env, requireRequestBackground(c));

  if (!profile) {
    throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
  }

  return c.json(profile);
});

// DELETE /admin/api/data/users/:id/sessions — revoke all user sessions
const adminDeleteUserSessions = createRoute({
  operationId: 'adminDeleteUserSessions',
  method: 'delete',
  path: '/users/{id}/sessions',
  tags: ['admin'],
  summary: 'Revoke all user sessions',
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: { description: 'Sessions revoked', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminDeleteUserSessions, async (c) => {
  const userId = c.req.param('id')!;
  await getAuthDb(c).deleteAllUserSessions(userId);
  return c.json({ ok: true, message: 'All sessions revoked.' });
});

// ─── Anon Index D1 Cleanup ───

// POST /admin/api/data/cleanup-anon — process KV-signaled _anon_index D1 cleanup
const adminCleanupAnon = createRoute({
  operationId: 'adminCleanupAnon',
  method: 'post',
  path: '/cleanup-anon',
  tags: ['admin'],
  summary: 'Cleanup anonymous user index',
  responses: {
    200: { description: 'Cleanup result', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminCleanupAnon, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const config = parseConfig(c.env);
  const retentionDays = config?.auth?.anonymousRetentionDays ?? 30;

  const deletedIds = await getAuthDb(c).cleanStaleAnonymousAccounts(retentionDays);

  // Clean D1 indexes
  for (const id of deletedIds) {
    await getAuthDb(c).deleteAnon(id).catch(() => {});
  }

  return c.json({ ok: true, cleaned: deletedIds.length });
});

// ─── Storage API ───

// GET /admin/api/data/storage/buckets — list configured buckets
const adminListBuckets = createRoute({
  operationId: 'adminListBuckets',
  method: 'get',
  path: '/storage/buckets',
  tags: ['admin'],
  summary: 'List configured storage buckets',
  responses: {
    200: { description: 'Buckets list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminListBuckets, (c) => {
  try {
    const config = parseConfig(c.env);
    const buckets = Object.keys(config?.storage?.buckets || {});
    return c.json({ buckets });
  } catch {
    return c.json({ buckets: [] });
  }
});

// GET /admin/api/data/storage/buckets/:name/objects — list objects in a bucket
const adminListBucketObjects = createRoute({
  operationId: 'adminListBucketObjects',
  method: 'get',
  path: '/storage/buckets/{name}/objects',
  tags: ['admin'],
  summary: 'List objects in a storage bucket',
  request: {
    params: z.object({ name: z.string() }),
  },
  responses: {
    200: { description: 'Objects list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

function requireAdminStorageBucket(env: Env, bucketName: string): void {
  if (bucketName === INTERNAL_STORAGE_NAMESPACE) {
    throw new FlareBaseError(404, `Bucket "${bucketName}" not found.`, undefined, 'not-found');
  }
  const config = parseConfig(env);
  const buckets = config?.storage?.buckets;
  if (!buckets || !Object.hasOwn(buckets, bucketName)) {
    throw new FlareBaseError(404, `Bucket "${bucketName}" not found.`, undefined, 'not-found');
  }
}

function validateAdminStoragePrefix(userPrefix: string): void {
  if (!userPrefix) return;
  const trimmed = userPrefix.endsWith('/') ? userPrefix.slice(0, -1) : userPrefix;
  if (trimmed) {
    validateStorageKey(trimmed);
  }
}

api.openapi(adminListBucketObjects, async (c) => {
  const bucketName = c.req.param('name')!;
  requireAdminStorageBucket(c.env, bucketName);
  const userPrefix = c.req.query('prefix') || '';
  validateAdminStoragePrefix(userPrefix);
  const delimiter = c.req.query('delimiter') || '';
  const prefix = `${bucketName}/${userPrefix}`;
  const cursor = c.req.query('cursor');
  const rawLimit = Number.parseInt(c.req.query('limit') || '50', 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 1000)) : 50;

  const listOptions: StorageListOptions = { prefix, limit, include: ['httpMetadata'] };
  if (cursor) listOptions.cursor = cursor;
  if (delimiter) listOptions.delimiter = delimiter;

  const result = await getObjectStorage(c.env).list(listOptions);
  const objects = result.objects.map((obj) => ({
    key: obj.key.replace(`${bucketName}/`, ''),
    size: obj.size,
    uploaded: obj.uploadedAt.toISOString(),
    httpMetadata: obj.httpMetadata,
  }));

  // Extract folder names from delimited prefixes
  const folders = (result.delimitedPrefixes || []).map((p: string) => p.replace(`${bucketName}/`, ''));

  return c.json({
    objects,
    folders,
    cursor: result.truncated ? result.cursor : null,
  });
});

// GET /admin/api/data/storage/buckets/:name/objects/:key — get object content (for preview)
const adminGetBucketObject = createRoute({
  operationId: 'adminGetBucketObject',
  method: 'get',
  path: '/storage/buckets/{name}/objects/{key}',
  tags: ['admin'],
  summary: 'Get a storage object content',
  request: {
    params: z.object({ name: z.string(), key: z.string() }),
  },
  responses: {
    200: { description: 'Object content' },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminGetBucketObject, async (c) => {
  const bucketName = c.req.param('name')!;
  requireAdminStorageBucket(c.env, bucketName);
  const key = c.req.param('key')!;
  validateStorageKey(key);
  const fullKey = `${bucketName}/${key}`;
  const obj = await getObjectStorage(c.env).get(fullKey);
  if (!obj || !hasStorageBody(obj)) throw new FlareBaseError(404, 'Object not found.', undefined, 'not-found');
  const headers = new Headers();
  applyStorageContentSecurityHeaders(headers, key, obj.httpMetadata?.contentType);
  headers.set('Cache-Control', 'private, max-age=3600');
  return new Response(obj.body, { headers });
});

// DELETE /admin/api/data/storage/buckets/:name/objects/:key+ — delete an object
const adminDeleteBucketObject = createRoute({
  operationId: 'adminDeleteBucketObject',
  method: 'delete',
  path: '/storage/buckets/{name}/objects/{key}',
  tags: ['admin'],
  summary: 'Delete a storage object',
  request: {
    params: z.object({ name: z.string(), key: z.string() }),
  },
  responses: {
    200: { description: 'Object deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminDeleteBucketObject, async (c) => {
  const bucketName = c.req.param('name')!;
  requireAdminStorageBucket(c.env, bucketName);
  const key = c.req.param('key')!;
  validateStorageKey(key);
  const fullKey = `${bucketName}/${key}`;

  await getObjectStorage(c.env).delete(fullKey);
  return c.json({ ok: true, deleted: fullKey });
});

// GET /admin/api/data/storage/buckets/:name/stats — bucket statistics
const adminGetBucketStats = createRoute({
  operationId: 'adminGetBucketStats',
  method: 'get',
  path: '/storage/buckets/{name}/stats',
  tags: ['admin'],
  summary: 'Get bucket statistics (total objects and size)',
  request: {
    params: z.object({ name: z.string() }),
  },
  responses: {
    200: { description: 'Bucket stats', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetBucketStats, async (c) => {
  const bucketName = c.req.param('name')!;
  requireAdminStorageBucket(c.env, bucketName);
  let totalObjects = 0;
  let totalSize = 0;
  let listCursor: string | undefined;

  do {
    const listOptions: StorageListOptions = { prefix: `${bucketName}/`, limit: 1000 };
    if (listCursor) listOptions.cursor = listCursor;
    const result = await getObjectStorage(c.env).list(listOptions);
    for (const obj of result.objects) {
      totalObjects++;
      totalSize += obj.size;
    }
    listCursor = result.truncated ? result.cursor : undefined;
  } while (listCursor);

  return c.json({ totalObjects, totalSize });
});

// POST /admin/api/data/storage/buckets/:name/signed-url — create signed download URL
const adminCreateSignedUrl = createRoute({
  operationId: 'adminCreateSignedUrl',
  method: 'post',
  path: '/storage/buckets/{name}/signed-url',
  tags: ['admin'],
  summary: 'Create a signed download URL for a storage object',
  request: {
    params: z.object({ name: z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            key: z.string(),
            expiresIn: z.string().optional(),
          }),
        },
      },
      required: true,
    },
  },
  responses: {
    200: { description: 'Signed URL created', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    500: { description: 'Server error', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminCreateSignedUrl, async (c) => {
  const bucketName = c.req.param('name')!;
  requireAdminStorageBucket(c.env, bucketName);
  const body = await c.req.json<{ key: string; expiresIn?: string }>();

  if (!body.key) {
    throw new FlareBaseError(400, 'Missing required field: key.', undefined, 'validation-failed');
  }
  validateStorageKey(body.key);

  // Check file exists
  const fullKey = `${bucketName}/${body.key}`;
  const obj = await getObjectStorage(c.env).head(fullKey);
  if (!obj) {
    throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
  }

  const secret = c.env.JWT_USER_SECRET;
  if (!secret) {
    throw new FlareBaseError(500, 'Signed URLs require JWT_USER_SECRET to be configured.', undefined, 'internal-error');
  }

  const expiresInMs = parseDuration(body.expiresIn || '1h');
  const expiresAt = Date.now() + expiresInMs;
  const token = await createSignedToken(body.key, bucketName, expiresAt, secret, {
    file: {
      size: obj.size,
      contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
      etag: obj.etag,
      uploadedAt: obj.uploadedAt?.toISOString(),
    },
  });

  // Build signed URL using the public storage endpoint
  const signedUrl = new URL(
    `/api/storage/${encodeURIComponent(bucketName)}/${encodeURIComponent(body.key)}`,
    resolvePublicRequestOrigin(c.req),
  );
  signedUrl.searchParams.set('token', token);

  return c.json({
    url: signedUrl.href,
    expiresAt: new Date(expiresAt).toISOString(),
  });
});

// ─── Schema API ───

// GET /admin/api/data/schema — full schema structure from config
const adminGetSchema = createRoute({
  operationId: 'adminGetSchema',
  method: 'get',
  path: '/schema',
  tags: ['admin'],
  summary: 'Get full schema structure from config',
  responses: {
    400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
    200: { description: 'Schema', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetSchema, (c) => {
  assertFlatAdminQuery(c.req.url);
  const config = parseConfig(c.env);
  const tables = resolveDatabaseTables(config);
  const pluginByTable = new Map<string, string>();
  for (const plugin of config.plugins ?? []) {
    if (!plugin?.tables || typeof plugin.tables !== 'object') continue;
    for (const tableName of Object.keys(plugin.tables)) {
      pluginByTable.set(tableName.toLowerCase(), plugin.name);
    }
  }
  const schema = Object.fromEntries(Object.entries(tables).map(([name, table]) => {
    const isAppTable = Object.hasOwn(config.database?.tables ?? {}, name);
    const pluginName = isAppTable ? undefined : pluginByTable.get(name.toLowerCase());
    return [name, {
      fields: table.schema ?? {},
      storage: table.storage ?? 'd1',
      indexes: table.indexes ?? [],
      fts: table.fts ?? [],
      ...(!isAppTable ? { managedByPlugin: true, ...(pluginName ? { pluginName } : {}) } : {}),
    }];
  }));
  const menu = resolveAdminMenu(config);
  const extensions = resolveAdminExtensions(config);
  const i18n = resolveAdminI18n(config);
  return c.json({
    schema,
    menu,
    extensions: {
      enabled: extensions.enabled,
      basePath: extensions.basePath,
      modules: extensions.modules,
    },
    i18n,
  });
});

// ─── Logs API ───

// GET /admin/api/data/logs — request logs (from KV, M10 logger)
const adminGetLogs = createRoute({
  operationId: 'adminGetLogs',
  method: 'get',
  path: '/logs',
  tags: ['admin'],
  summary: 'Get request logs',
  responses: {
    200: { description: 'Logs', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetLogs, async (c) => {
  const limit = parseInt(c.req.query('limit') || '50', 10);
  const prefix = c.req.query('prefix') || 'log:';
  const level = c.req.query('level') || '';
  const pathFilter = c.req.query('path') || '';
  const category = c.req.query('category') || '';

  try {
    const doLogs = await fetchRecentLogsFromDo(c.env, { limit, level, pathFilter, category });
    if (doLogs !== null) {
      return c.json({ logs: doLogs, cursor: null });
    }

    const kv = requireInternalKv(c.env);
    const list = await kv.list({ prefix, limit });
    const fetchedLogs = await mapWithConcurrency(
      list.keys,
      KV_READ_CONCURRENCY,
      (key) => kv.getJson(key),
    );
    let logs: Array<Record<string, unknown>> = fetchedLogs.filter(
      (value): value is Record<string, unknown> => Boolean(value),
    );

    if (level) {
      logs = logs.filter((log) => matchesLogLevel(getLogStatusCode(log), level));
    }

    if (pathFilter) {
      logs = logs.filter((log) => String(log.path ?? '').includes(pathFilter));
    }

    if (category) {
      logs = logs.filter((log) => String(log.category ?? '').toLowerCase() === category.toLowerCase());
    }

    return c.json({ logs, cursor: list.cursor ?? null });
  } catch {
    return c.json({ logs: [], cursor: null });
  }
});

// ─── Monitoring API ───

// GET /admin/api/data/monitoring — live monitoring stats
const adminGetMonitoring = createRoute({
  operationId: 'adminGetMonitoring',
  method: 'get',
  path: '/monitoring',
  tags: ['admin'],
  summary: 'Get live monitoring stats',
  responses: {
    200: { description: 'Monitoring stats', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetMonitoring, async (c) => {
  return c.json(await fetchUnifiedMonitoringStats(c.env));
});

// ─── Analytics API ───

// GET /admin/api/data/analytics — analytics dashboard data
const adminGetAnalytics = createRoute({
  operationId: 'adminGetAnalytics',
  method: 'get',
  path: '/analytics',
  tags: ['admin'],
  summary: 'Get analytics dashboard data',
  request: {
    query: z.object({
      range: z.string().optional().openapi({ description: 'Time range (e.g. 1h, 6h, 24h, 7d, 30d)', example: '24h' }),
      category: z.string().optional().openapi({ description: 'Filter by category', example: 'db' }),
      metric: z.string().optional().openapi({ description: 'Metric type (overview, timeSeries, breakdown, topEndpoints)', example: 'overview' }),
      groupBy: z.string().optional().openapi({ description: 'Optional group-by override (minute, tenMinute, hour, day)', example: 'hour' }),
      start: z.string().optional().openapi({ description: 'Custom ISO start time' }),
      end: z.string().optional().openapi({ description: 'Custom ISO end time' }),
      excludeCategory: z.string().optional().openapi({ description: 'Exclude a category from the result set', example: 'admin' }),
    }),
  },
  responses: {
    200: { description: 'Analytics data', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetAnalytics, async (c) => {
  const range = c.req.query('range') || '24h';
  const category = c.req.query('category') || '';
  const metric = c.req.query('metric') || 'overview';
  const start = c.req.query('start') || undefined;
  const end = c.req.query('end') || undefined;
  const excludeCategory = c.req.query('excludeCategory') || undefined;

  const { executeAnalyticsQuery, resolveAnalyticsGroupBy } = await import('../lib/analytics-query.js');
  const groupBy = resolveAnalyticsGroupBy(range, start, end, c.req.query('groupBy') || undefined);

  const result = await executeAnalyticsQuery(getAnalytics(c.env), { range, category, metric, groupBy, start, end, excludeCategory });
  return c.json(result);
});

// GET /admin/api/data/analytics/events — proxy custom events query for admin dashboard
const adminGetAnalyticsEvents = createRoute({
  operationId: 'adminGetAnalyticsEvents',
  method: 'get',
  path: '/analytics/events',
  tags: ['admin'],
  summary: 'Query analytics events for admin dashboard',
  responses: {
    200: { description: 'Events data', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

const AUTH_SYSTEM_EVENTS = ['signup', 'signin', 'signout', 'password_reset', 'oauth'];

api.openapi(adminGetAnalyticsEvents, async (c) => {
  const range = c.req.query('range') || '24h';
  const type = c.req.query('type') || '';
  const event = (c.req.query('event') || '').trim();
  const userId = c.req.query('userId') || '';
  const metric = c.req.query('metric') || 'list';
  const groupBy = c.req.query('groupBy') || 'hour';
  const limit = c.req.query('limit') || '100';
  const cursor = c.req.query('cursor') || '';

  const { queryAnalyticsEvents } = await import('../lib/analytics-query.js');
  const result = await queryAnalyticsEvents(getAnalytics(c.env), {
    range,
    event: event || (type && type !== 'all' && type !== 'custom' ? type : undefined),
    excludeEvents: !event && type === 'custom' ? AUTH_SYSTEM_EVENTS : undefined,
    userId,
    metric,
    groupBy,
    limit,
    cursor,
  });
  return c.json(result);
});

// ─── Overview API ───

// GET /admin/api/data/overview — project overview for dashboard home
const adminGetOverview = createRoute({
  operationId: 'adminGetOverview',
  method: 'get',
  path: '/overview',
  tags: ['admin'],
  summary: 'Get project overview for dashboard home',
  request: {
    query: z.object({
      range: z.string().optional().openapi({ description: 'Time range (e.g. 1h, 6h, 24h, 7d, 30d)', example: '24h' }),
      groupBy: z.string().optional().openapi({ description: 'Optional group-by override (minute, tenMinute, hour, day)', example: 'hour' }),
    }),
  },
  responses: {
    200: { description: 'Overview data', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetOverview, async (c) => {
  const { executeAnalyticsQuery, resolveAnalyticsGroupBy, resolveOverviewAutoRange } = await import('../lib/analytics-query.js');
  const requestedRange = c.req.query('range');
  const effectiveRange =
    requestedRange === '1h' || requestedRange === '6h' || requestedRange === '24h'
      ? requestedRange
      : await resolveOverviewAutoRange(getAnalytics(c.env));
  const groupBy = resolveAnalyticsGroupBy(effectiveRange, undefined, undefined, c.req.query('groupBy') || undefined);

  const [userCountResult, configResult, analyticsResult, liveStatsResult] = await Promise.allSettled([
    // User count from D1
    (async () => {
      await getAuthDb(c).ensureAuthSchema();
      return getAuthDb(c).countUsers();
    })(),
    // Config info (tables, buckets, auth providers)
    (async () => {
      const config = parseConfig(c.env);
      const totalTables = Object.keys(resolveDatabaseTables(config)).length;
      const storageConfig = config.storage ?? {} as Record<string, unknown>;
      const buckets = Object.keys((storageConfig as Record<string, unknown>).buckets ?? {});
      const serviceKeyCount = config.serviceKeys?.keys.length ?? 0;
      const providers = [...(config.auth?.allowedOAuthProviders ?? [])];
      if (config.auth?.miniPrograms?.wechat?.enabled && !providers.includes('wechat-mp')) {
        providers.push('wechat-mp');
      }
      return {
        totalTables,
        storageBuckets: buckets,
        serviceKeyCount,
        authProviders: providers,
      };
    })(),
    // Analytics summary
    executeAnalyticsQuery(getAnalytics(c.env), { range: effectiveRange, category: '', metric: 'overview', groupBy }),
    fetchUnifiedMonitoringStats(c.env),
  ]);

  const totalUsers = userCountResult.status === 'fulfilled' ? userCountResult.value : 0;
  const config = configResult.status === 'fulfilled' ? configResult.value : {
    totalTables: 0, storageBuckets: [], serviceKeyCount: 0, authProviders: [],
  };
  const analytics = analyticsResult.status === 'fulfilled' ? analyticsResult.value : {
    summary: { totalRequests: 0, totalErrors: 0, avgLatency: 0, uniqueUsers: 0 },
    timeSeries: [],
    breakdown: [],
    topItems: [],
  };
  const live = liveStatsResult.status === 'fulfilled'
    ? liveStatsResult.value as { activeConnections: number; channels: number }
    : { activeConnections: 0, channels: 0 };

  return c.json({
    project: {
      totalUsers,
      totalTables: config.totalTables,
      storageBuckets: config.storageBuckets,
      serviceKeyCount: config.serviceKeyCount,
      authProviders: config.authProviders,
      liveConnections: live.activeConnections,
      liveChannels: live.channels,
    },
    traffic: {
      appliedRange: effectiveRange,
      summary: analytics.summary,
      timeSeries: analytics.timeSeries,
      breakdown: analytics.breakdown,
      topItems: analytics.topItems,
    },
  });
});

// Local schema sidecar only. The signed command carries names, never a query.
const devTableName = z.string().regex(/^[a-z][a-z0-9_]*$/i).refine(
  (name) => !name.toLowerCase().startsWith('sqlite_'),
);
const devRenameClaims = z.strictObject({
  iss: z.literal('flarebase:dev-schema'),
  aud: z.literal('flarebase:rename-table'),
  iat: z.number(),
  exp: z.number(),
  oldName: devTableName,
  newName: devTableName,
  rollback: z.boolean(),
});

api.post('/dev/rename-table', async (c) => {
  const config = parseConfig(c.env);
  const secret = c.env.JWT_ADMIN_SECRET;
  if (config.release === true || c.env.FLAREBASE_RUNTIME_MODE !== 'local-development'
    || !c.env.FLAREBASE_DEV_SIDECAR_PORT || !secret) {
    throw new FlareBaseError(404, 'Not found.');
  }
  if (!c.get('adminId' as never)) {
    throw new FlareBaseError(401, 'An active admin session is required.');
  }
  const body = z.strictObject({ proof: z.string().max(4096) })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    throw new FlareBaseError(400, 'Expected a signed table rename command.');
  }

  let claims: unknown;
  try {
    ({ payload: claims } = await jwtVerify(body.data.proof, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      issuer: 'flarebase:dev-schema',
      audience: 'flarebase:rename-table',
      requiredClaims: ['iat', 'exp'],
      maxTokenAge: '30s',
    }));
  } catch {
    throw new FlareBaseError(401, 'Invalid or expired table rename command.');
  }
  const command = devRenameClaims.safeParse(claims);
  if (!command.success) throw new FlareBaseError(400, 'Invalid table rename command.');
  assertFlatAdminQuery(c.req.url);
  const { oldName, newName, rollback } = command.data;
  const configTables = config.database?.tables ?? {};
  if (!Object.hasOwn(configTables, oldName)) {
    throw new FlareBaseError(404, 'Only a configured application table can be renamed.');
  }
  if (configTables[oldName].storage === 'do') {
    throw new FlareBaseError(400, 'DO tables cannot be renamed.');
  }
  const tables = resolveDatabaseTables(config);
  if (Object.keys(tables).some(name => name.toLowerCase() === newName.toLowerCase())) {
    throw new FlareBaseError(409, 'The new table name is already configured.');
  }
  const db = c.env.DB;
  if (!db) throw new FlareBaseError(500, 'Local DB binding is unavailable.');
  const { schema } = createD1TableStorage(db, tables);
  const referencedBy = schema.findReferencingTable(oldName);
  if (referencedBy) {
    throw new FlareBaseError(409, `Table '${referencedBy}' has a foreign key to this table. Use a coordinated schema migration.`);
  }
  try {
    const renamedCatalog = Object.fromEntries(Object.entries(tables).map(([name, table]) => [
      name === oldName ? newName : name, table,
    ]));
    resolveDatabaseTables({ database: { tables: renamedCatalog } });
  } catch {
    throw new FlareBaseError(409, 'The new name collides with reserved objects in the table catalog.');
  }
  try {
    const renamed = await schema.renameTable(oldName, newName, { rollback });
    if (!renamed && rollback) throw new FlareBaseError(409, 'The rollback source table does not exist.');
    return c.json({ renamed });
  } catch (error) {
    if (error instanceof FlareBaseError) throw error;
    throw new FlareBaseError(409, 'Could not rename the backing table.');
  }
});

// ─── Batch Import API ───

api.use('/tables/:name/import', bodyLimit({
  maxSize: PRIMARY_BATCH_MAX_BODY_BYTES,
  onError: (c) => c.json({ code: 413, message: 'Import request body exceeds 1 MiB.' }, 413),
}));

// POST /admin/api/data/tables/:name/import — batch import records
const adminImportTable = createRoute({
  operationId: 'adminImportTable',
  method: 'post',
  path: '/tables/{name}/import',
  tags: ['admin'],
  summary: 'Batch import records into a table',
  request: {
    params: z.object({ name: z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            records: z.array(z.record(z.string(), z.unknown())).min(1).max(1000),
            mode: z.enum(['create', 'upsert']).optional(),
          }).strict(),
        },
      },
      required: true,
    },
  },
  responses: {
    413: { description: 'Import request too large', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
    200: { description: 'Import result', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminImportTable, async (c) => {
  assertFlatAdminQuery(c.req.url);
  const tableName = c.req.param('name')!;
  const menuId = c.req.query('menu');
  if (menuId) {
    assertMenuTableAccess(parseConfig(c.env), menuId, tableName, 'import');
  }
  const { records, mode } = await c.req.json<{ records: Record<string, unknown>[]; mode?: 'create' | 'upsert' }>();
  const result = await importPrimaryD1Records(c.env, tableName, records, mode === 'upsert');
  return c.json({ ...result, total: records.length });
});

// ─── Rules Test API ───

const adminRuleInput = z.object({
  table: z.string().min(1),
  auth: z.record(z.string(), z.unknown()).nullable(),
  record: z.record(z.string(), z.unknown()).optional(),
  operations: z.array(z.enum(['read', 'insert', 'update', 'delete'])).min(1).max(4),
}).strict();

// POST /admin/api/data/rules-test — evaluate table rules with simulated auth context
const adminRulesTest = createRoute({
  operationId: 'adminRulesTest',
  method: 'post',
  path: '/rules-test',
  tags: ['admin'],
  summary: 'Evaluate access rules with simulated auth context',
  request: {
    body: {
      content: {
        'application/json': {
          schema: adminRuleInput,
        },
      },
      required: true,
    },
  },
  responses: {
    200: { description: 'Rules test results', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminRulesTest, async (c) => {
  assertFlatAdminQuery(c.req.url);
  const body = await c.req.json<z.infer<typeof adminRuleInput>>();
  const config = parseConfig(c.env);
  const tables = resolveDatabaseTables(config);
  if (!Object.hasOwn(tables, body.table)) {
    throw new FlareBaseError(404, `Table '${body.table}' not found.`, undefined, 'not-found');
  }
  const access = getTableAccess(tables[body.table]);
  const release = config.release === true;
  const results = await Promise.all(body.operations.map(async (operation) => {
    const rule = access?.[operation];
    return {
      operation,
      allowed: await evaluatePrimaryTableRule(rule, release, operation, body.auth as AuthContext | null, body.record ?? {}),
      rule: typeof rule === 'function'
        ? `access.${operation}()`
        : rule === undefined
          ? `(no rule defined — ${release ? 'denied in release mode' : 'allowed in dev mode'})`
          : `access.${operation} = ${String(rule)}`,
    };
  }));
  return c.json({ results });
});

// ─── Functions List API ───

// GET /admin/api/data/functions — list registered functions from config
const adminListFunctions = createRoute({
  operationId: 'adminListFunctions',
  method: 'get',
  path: '/functions',
  tags: ['admin'],
  summary: 'List registered functions from config',
  responses: {
    200: { description: 'Functions list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminListFunctions, (c) => {
  // Functions are discovered from the registry populated at startup from
  // ./functions (file-system routing) and plugins, not from config keys.
  const entries = new Map<string, { path: string; methods: Set<string>; type: string; auth?: string }>();
  for (const [key, def] of getRegisteredFunctions()) {
    const name = getRegistryName(key, def);
    if (name.startsWith('__hook__/')) continue;
    const trigger = def.trigger as unknown as { type: string; method?: string; path?: string };
    const path = trigger.type === 'http'
      ? String(trigger.path ?? name).trim().replace(/^\/+|\/+$/g, '')
      : name;
    const id = `${trigger.type}:${path}`;
    const entry = entries.get(id) ?? { path, methods: new Set<string>(), type: trigger.type };
    if (trigger.type === 'http') entry.methods.add((trigger.method || '*').toUpperCase());
    entries.set(id, entry);
  }
  const functions = [...entries.values()]
    .map(({ path, methods, type }) => ({
      path,
      methods: type === 'http'
        ? (methods.has('*') ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] : [...methods])
        : [],
      type,
    }))
    .sort((l, r) => l.path.localeCompare(r.path));
  return c.json({ functions });
});

// ─── Config Info API ───

// GET /admin/api/data/config-info — environment and config overview
const adminGetConfigInfo = createRoute({
  operationId: 'adminGetConfigInfo',
  method: 'get',
  path: '/config-info',
  tags: ['admin'],
  summary: 'Get environment and config overview',
  responses: {
    200: { description: 'Config info', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetConfigInfo, (c) => {
  try {
    const config = parseConfig(c.env);

    const database = { tableCount: Object.keys(resolveDatabaseTables(config)).length };

    const storageConfig = config.storage ?? {} as Record<string, unknown>;
    const buckets = Object.keys((storageConfig as Record<string, unknown>).buckets ?? {});

    // Key identifiers are display metadata; never include any part of a secret.
    const serviceKeyList = (config.serviceKeys?.keys ?? []).map(({ kid }) => kid);
    const serviceKeyCount = serviceKeyList.length;

    // Native resources
    const kvNamespaces = Object.keys(config.kv ?? {});
    const vectorizeIndexes = Object.keys(config.vectorize ?? {});
    const rateLimiting = buildRateLimitSummary(config);

    return c.json({
      release: config.release ?? false,
      database,
      storageBuckets: buckets,
      serviceKeyCount,
      serviceKeys: serviceKeyList,
      bindings: {
        kv: kvNamespaces,
        vectorize: vectorizeIndexes,
      },
      auth: {
        providers: config.auth?.allowedOAuthProviders ?? [],
        anonymousAuth: config.auth?.anonymousAuth ?? false,
      },
      miniPrograms: {
        wechat: Boolean(config.auth?.miniPrograms?.wechat?.enabled),
      },
      rateLimiting,
    });
  } catch {
    return c.json({
      release: false,
      database: { tableCount: 0 },
      storageBuckets: [],
      serviceKeyCount: 0,
      bindings: { kv: [], vectorize: [] },
      auth: { providers: [], anonymousAuth: false },
      miniPrograms: { wechat: false },
      rateLimiting: [],
    });
  }
});

// ─── Recent Logs API (enhanced polling for real-time) ───

// GET /admin/api/data/logs/recent — recent request logs with filtering
const adminGetRecentLogs = createRoute({
  operationId: 'adminGetRecentLogs',
  method: 'get',
  path: '/logs/recent',
  tags: ['admin'],
  summary: 'Get recent request logs with filtering',
  responses: {
    200: { description: 'Recent logs', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetRecentLogs, async (c) => {
  const limit = parseInt(c.req.query('limit') || '100', 10);
  const level = c.req.query('level') || '';
  const pathFilter = c.req.query('path') || '';
  const category = c.req.query('category') || '';

  try {
    const doLogs = await fetchRecentLogsFromDo(c.env, { limit, level, pathFilter, category });
    if (doLogs !== null) {
      return c.json({ logs: doLogs, total: doLogs.length });
    }

    const kv = requireInternalKv(c.env);
    const list = await kv.list({ prefix: 'log:', limit: Math.min(limit, 200) });
    const fetchedLogs = await mapWithConcurrency(
      list.keys,
      KV_READ_CONCURRENCY,
      (key) => kv.getJson(key),
    );
    let logs: Array<Record<string, unknown>> = fetchedLogs.filter(
      (value): value is Record<string, unknown> => Boolean(value),
    );

    // Apply filters
    if (level) {
      logs = logs.filter((log) => {
        return matchesLogLevel(getLogStatusCode(log), level);
      });
    }

    if (pathFilter) {
      logs = logs.filter((log) => String(log.path ?? '').includes(pathFilter));
    }

    if (category) {
      logs = logs.filter((log) => String(log.category ?? '').toLowerCase() === category.toLowerCase());
    }

    return c.json({ logs, total: logs.length });
  } catch {
    return c.json({ logs: [], total: 0 });
  }
});

// ─── Auth Settings API ───

const BUILTIN_OAUTH_PROVIDERS = [
  'google', 'github', 'apple', 'discord', 'microsoft', 'facebook',
  'kakao', 'naver', 'x', 'reddit', 'line', 'slack', 'spotify', 'twitch',
] as const;

const EMAIL_TEMPLATE_TYPES = [
  'verification',
  'passwordReset',
  'magicLink',
  'emailOtp',
  'emailChange',
] as const;

type EmailTemplateType = (typeof EMAIL_TEMPLATE_TYPES)[number];

function assertOptionalAuthDuration(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    parseAuthDuration(trimmed);
  } catch {
    throw new FlareBaseError(
      400,
      `${label} must be a duration such as 15m, 2h, or 7d.`,
      undefined,
      'validation-failed',
    );
  }
  return trimmed;
}

function assertValidRedirectUrlEntry(entry: string, release: boolean): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    throw new FlareBaseError(400, 'Redirect URL entries cannot be empty.', undefined, 'validation-failed');
  }
  const probe = trimmed.endsWith('/*') ? `${trimmed.slice(0, -1)}` : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(probe);
  } catch {
    throw new FlareBaseError(400, `Invalid redirect URL '${entry}'.`, undefined, 'validation-failed');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new FlareBaseError(400, `Invalid redirect URL '${entry}'.`, undefined, 'validation-failed');
  }
  if (parsed.hostname.includes('*')) {
    throw new FlareBaseError(400, `Wildcard hostnames are not allowed in redirect URL '${entry}'.`, undefined, 'validation-failed');
  }
  if (release && parsed.protocol !== 'https:') {
    throw new FlareBaseError(
      400,
      `Redirect URL '${entry}' must use https:// in release mode.`,
      undefined,
      'validation-failed',
    );
  }
  return trimmed;
}

function assertValidPasskeyOrigin(entry: string, release: boolean): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    throw new FlareBaseError(400, 'Passkey origin entries cannot be empty.', undefined, 'validation-failed');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FlareBaseError(400, `Invalid passkey origin '${entry}'.`, undefined, 'validation-failed');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username
    || parsed.password
    || parsed.hostname.includes('*')
    || (parsed.pathname !== '' && parsed.pathname !== '/')
    || parsed.search
    || parsed.hash
  ) {
    throw new FlareBaseError(400, `Invalid passkey origin '${entry}'.`, undefined, 'validation-failed');
  }
  if (release && parsed.protocol !== 'https:') {
    throw new FlareBaseError(
      400,
      `Passkey origin '${entry}' must use https:// in release mode.`,
      undefined,
      'validation-failed',
    );
  }
  return parsed.origin;
}

function normalizeCaptchaHostnameInput(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed || trimmed.includes('*')) {
    throw new FlareBaseError(
      400,
      `Invalid CAPTCHA hostname '${entry}'. Provide an exact hostname without wildcards, schemes, ports, or paths.`,
      undefined,
      'validation-failed',
    );
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (
      parsed.username
      || parsed.password
      || parsed.port
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
    ) {
      throw new Error('invalid');
    }
    return parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  } catch {
    throw new FlareBaseError(
      400,
      `Invalid CAPTCHA hostname '${entry}'. Provide an exact hostname without wildcards, schemes, ports, or paths.`,
      undefined,
      'validation-failed',
    );
  }
}

function normalizeNullableStringField(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildAuthSettingsResponse(env: Env) {
  const config = parseConfig(env);
  const snapshot = getCachedRuntimeSettings(env);
  const authConfig = config.auth ?? {};
  const passkeysOrigin = Array.isArray(authConfig.passkeys?.origin)
    ? authConfig.passkeys.origin
    : authConfig.passkeys?.origin
      ? [authConfig.passkeys.origin]
      : [];

  const oauth: Record<string, { clientId: string | null; hasClientSecret: boolean }> = {};
  for (const provider of BUILTIN_OAUTH_PROVIDERS) {
    const entry = authConfig.oauth?.[provider] as { clientId?: unknown; clientSecret?: unknown } | undefined;
    const clientId = typeof entry?.clientId === 'string' && entry.clientId.trim().length > 0
      ? entry.clientId.trim()
      : null;
    const hasClientSecret = typeof entry?.clientSecret === 'string' && entry.clientSecret.trim().length > 0;
    oauth[provider] = { clientId, hasClientSecret };
  }

  const wechat = authConfig.miniPrograms?.wechat;
  const wechatAppId = typeof wechat?.appId === 'string' && wechat.appId.trim().length > 0
    ? wechat.appId.trim()
    : null;
  const wechatHasAppSecret = typeof wechat?.appSecret === 'string' && wechat.appSecret.trim().length > 0;

  return {
    source: snapshot?.auth || snapshot?.authOAuth ? ('runtime' as const) : ('config' as const),
    providers: Array.isArray(authConfig.allowedOAuthProviders) ? authConfig.allowedOAuthProviders : [],
    emailAuth: authConfig.emailAuth !== false,
    anonymousAuth: Boolean(authConfig.anonymousAuth),
    phoneAuth: Boolean(authConfig.phoneAuth),
    allowedRedirectUrls: Array.isArray(authConfig.allowedRedirectUrls) ? authConfig.allowedRedirectUrls : [],
    session: {
      accessTokenTTL: authConfig.session?.accessTokenTTL ?? null,
      refreshTokenTTL: authConfig.session?.refreshTokenTTL ?? null,
      maxActiveSessions: typeof authConfig.session?.maxActiveSessions === 'number'
        ? authConfig.session.maxActiveSessions
        : null,
      cookie: {
        enabled: authConfig.session?.cookie?.enabled === true,
        name: authConfig.session?.cookie?.name ?? null,
        sameSite: authConfig.session?.cookie?.sameSite ?? 'strict',
      },
    },
    magicLink: {
      enabled: Boolean(authConfig.magicLink?.enabled),
      autoCreate: authConfig.magicLink?.autoCreate !== false,
      tokenTTL: authConfig.magicLink?.tokenTTL ?? null,
    },
    emailOtp: {
      enabled: Boolean(authConfig.emailOtp?.enabled),
      autoCreate: authConfig.emailOtp?.autoCreate !== false,
    },
    mfa: {
      totp: Boolean(authConfig.mfa?.totp),
    },
    passwordPolicy: {
      minLength: typeof authConfig.passwordPolicy?.minLength === 'number'
        ? authConfig.passwordPolicy.minLength
        : null,
      requireUppercase: Boolean(authConfig.passwordPolicy?.requireUppercase),
      requireLowercase: Boolean(authConfig.passwordPolicy?.requireLowercase),
      requireNumber: Boolean(authConfig.passwordPolicy?.requireNumber),
      requireSpecial: Boolean(authConfig.passwordPolicy?.requireSpecial),
      checkLeaked: Boolean(authConfig.passwordPolicy?.checkLeaked),
    },
    passkeys: {
      enabled: Boolean(authConfig.passkeys?.enabled),
      rpName: authConfig.passkeys?.rpName ?? null,
      rpID: authConfig.passkeys?.rpID ?? null,
      origin: passkeysOrigin,
    },
    oauth,
    miniPrograms: {
      wechat: {
        enabled: Boolean(wechat?.enabled),
        appId: wechatAppId,
        hasAppSecret: wechatHasAppSecret,
      },
    },
  };
}

function emptyAuthSettingsResponse() {
  const oauth: Record<string, { clientId: string | null; hasClientSecret: boolean }> = {};
  for (const provider of BUILTIN_OAUTH_PROVIDERS) {
    oauth[provider] = { clientId: null, hasClientSecret: false };
  }
  return {
    source: 'config' as const,
    providers: [],
    emailAuth: true,
    anonymousAuth: false,
    phoneAuth: false,
    allowedRedirectUrls: [],
    session: {
      accessTokenTTL: null,
      refreshTokenTTL: null,
      maxActiveSessions: null,
      cookie: {
        enabled: false,
        name: null,
        sameSite: 'strict',
      },
    },
    magicLink: {
      enabled: false,
      autoCreate: true,
      tokenTTL: null,
    },
    emailOtp: {
      enabled: false,
      autoCreate: true,
    },
    mfa: {
      totp: false,
    },
    passwordPolicy: {
      minLength: null,
      requireUppercase: false,
      requireLowercase: false,
      requireNumber: false,
      requireSpecial: false,
      checkLeaked: false,
    },
    passkeys: {
      enabled: false,
      rpName: null,
      rpID: null,
      origin: [],
    },
    oauth,
    miniPrograms: {
      wechat: {
        enabled: false,
        appId: null,
        hasAppSecret: false,
      },
    },
  };
}

// GET /admin/api/data/auth/settings — auth & provider settings
const adminGetAuthSettings = createRoute({
  operationId: 'adminGetAuthSettings',
  method: 'get',
  path: '/auth/settings',
  tags: ['admin'],
  summary: 'Get auth and provider settings',
  responses: {
    200: { description: 'Auth settings', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetAuthSettings, (c) => {
  try {
    return c.json(buildAuthSettingsResponse(c.env));
  } catch {
    return c.json(emptyAuthSettingsResponse());
  }
});

const authSettingsUpdateSchema = z.strictObject({
  emailAuth: z.boolean().optional(),
  anonymousAuth: z.boolean().optional(),
  phoneAuth: z.boolean().optional(),
  allowedOAuthProviders: z.array(z.string()).optional(),
  allowedRedirectUrls: z.array(z.string()).optional(),
  session: z.strictObject({
    accessTokenTTL: z.string().nullable().optional(),
    refreshTokenTTL: z.string().nullable().optional(),
    maxActiveSessions: z.number().int().min(0).max(1000).nullable().optional(),
  }).optional(),
  magicLink: z.strictObject({
    enabled: z.boolean().optional(),
    autoCreate: z.boolean().optional(),
    tokenTTL: z.string().nullable().optional(),
  }).optional(),
  emailOtp: z.strictObject({
    enabled: z.boolean().optional(),
    autoCreate: z.boolean().optional(),
  }).optional(),
  mfa: z.strictObject({
    totp: z.boolean().optional(),
  }).optional(),
  passwordPolicy: z.strictObject({
    minLength: z.number().int().min(1).max(256).nullable().optional(),
    requireUppercase: z.boolean().optional(),
    requireLowercase: z.boolean().optional(),
    requireNumber: z.boolean().optional(),
    requireSpecial: z.boolean().optional(),
    checkLeaked: z.boolean().optional(),
  }).optional(),
  passkeys: z.strictObject({
    enabled: z.boolean().optional(),
    rpName: z.string().nullable().optional(),
    rpID: z.string().nullable().optional(),
    origin: z.array(z.string()).optional(),
  }).optional(),
  oauth: z.record(z.string(), z.strictObject({
    clientId: z.string().nullable().optional(),
    clientSecret: z.string().nullable().optional(),
  })).optional(),
  miniPrograms: z.strictObject({
    wechat: z.strictObject({
      enabled: z.boolean().optional(),
      appId: z.string().nullable().optional(),
      appSecret: z.string().nullable().optional(),
    }).optional(),
  }).optional(),
});

type AuthSettingsUpdateInput = z.infer<typeof authSettingsUpdateSchema>;

// PUT /admin/api/data/auth/settings — save runtime auth settings to D1
const adminUpdateAuthSettings = createRoute({
  operationId: 'adminUpdateAuthSettings',
  method: 'put',
  path: '/auth/settings',
  tags: ['admin'],
  summary: 'Update runtime auth settings',
  request: {
    body: {
      content: { 'application/json': { schema: authSettingsUpdateSchema } },
      required: true,
    },
  },
  responses: {
    200: { description: 'Updated auth settings', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Validation error', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminUpdateAuthSettings, async (c) => {
  const body = await c.req.json<AuthSettingsUpdateInput>();
  const currentConfig = parseConfig(c.env);
  const release = currentConfig.release === true;
  const snapshot = await hydrateRuntimeSettings(c.env, { force: true });
  const existingAuth = snapshot?.auth ?? {};
  const existingOAuth = snapshot?.authOAuth ?? {};

  const nextAuth: NonNullable<typeof snapshot>['auth'] = {
    ...existingAuth,
  };

  if (body.emailAuth !== undefined) nextAuth.emailAuth = body.emailAuth;
  if (body.anonymousAuth !== undefined) nextAuth.anonymousAuth = body.anonymousAuth;
  if (body.phoneAuth !== undefined) nextAuth.phoneAuth = body.phoneAuth;

  if (body.allowedOAuthProviders !== undefined) {
    const normalizedProviders: string[] = [];
    for (const provider of body.allowedOAuthProviders) {
      const trimmed = provider.trim();
      const isBuiltin = (BUILTIN_OAUTH_PROVIDERS as readonly string[]).includes(trimmed);
      const isOidc = /^oidc:[A-Za-z0-9._-]+$/.test(trimmed);
      if (!isBuiltin && !isOidc) {
        throw new FlareBaseError(400, `Unsupported OAuth provider '${provider}'.`, undefined, 'validation-failed');
      }
      if (!normalizedProviders.includes(trimmed)) {
        normalizedProviders.push(trimmed);
      }
    }
    nextAuth.allowedOAuthProviders = normalizedProviders;
  }

  if (body.allowedRedirectUrls !== undefined) {
    nextAuth.allowedRedirectUrls = body.allowedRedirectUrls.map((entry) =>
      assertValidRedirectUrlEntry(entry, release),
    );
  }

  if (body.session) {
    const accessTokenTTL = assertOptionalAuthDuration(body.session.accessTokenTTL, 'session.accessTokenTTL');
    const refreshTokenTTL = assertOptionalAuthDuration(body.session.refreshTokenTTL, 'session.refreshTokenTTL');
    nextAuth.session = {
      ...(existingAuth.session ?? {}),
      ...(accessTokenTTL !== undefined ? { accessTokenTTL } : {}),
      ...(refreshTokenTTL !== undefined ? { refreshTokenTTL } : {}),
      ...(body.session.maxActiveSessions !== undefined
        ? { maxActiveSessions: body.session.maxActiveSessions }
        : {}),
    };
  }

  if (body.magicLink) {
    const tokenTTL = assertOptionalAuthDuration(body.magicLink.tokenTTL, 'magicLink.tokenTTL');
    nextAuth.magicLink = {
      ...(existingAuth.magicLink ?? {}),
      ...(body.magicLink.enabled !== undefined ? { enabled: body.magicLink.enabled } : {}),
      ...(body.magicLink.autoCreate !== undefined ? { autoCreate: body.magicLink.autoCreate } : {}),
      ...(tokenTTL !== undefined ? { tokenTTL } : {}),
    };
  }

  if (body.emailOtp) {
    nextAuth.emailOtp = {
      ...(existingAuth.emailOtp ?? {}),
      ...(body.emailOtp.enabled !== undefined ? { enabled: body.emailOtp.enabled } : {}),
      ...(body.emailOtp.autoCreate !== undefined ? { autoCreate: body.emailOtp.autoCreate } : {}),
    };
  }

  if (body.mfa) {
    nextAuth.mfa = {
      ...(existingAuth.mfa ?? {}),
      ...(body.mfa.totp !== undefined ? { totp: body.mfa.totp } : {}),
    };
  }

  if (body.passwordPolicy) {
    nextAuth.passwordPolicy = {
      ...(existingAuth.passwordPolicy ?? {}),
      ...(body.passwordPolicy.minLength !== undefined ? { minLength: body.passwordPolicy.minLength } : {}),
      ...(body.passwordPolicy.requireUppercase !== undefined
        ? { requireUppercase: body.passwordPolicy.requireUppercase }
        : {}),
      ...(body.passwordPolicy.requireLowercase !== undefined
        ? { requireLowercase: body.passwordPolicy.requireLowercase }
        : {}),
      ...(body.passwordPolicy.requireNumber !== undefined
        ? { requireNumber: body.passwordPolicy.requireNumber }
        : {}),
      ...(body.passwordPolicy.requireSpecial !== undefined
        ? { requireSpecial: body.passwordPolicy.requireSpecial }
        : {}),
      ...(body.passwordPolicy.checkLeaked !== undefined
        ? { checkLeaked: body.passwordPolicy.checkLeaked }
        : {}),
    };
  }

  if (body.passkeys) {
    nextAuth.passkeys = {
      ...(existingAuth.passkeys ?? {}),
      ...(body.passkeys.enabled !== undefined ? { enabled: body.passkeys.enabled } : {}),
      ...(body.passkeys.rpName !== undefined
        ? { rpName: normalizeNullableStringField(body.passkeys.rpName) }
        : {}),
      ...(body.passkeys.rpID !== undefined
        ? { rpID: normalizeNullableStringField(body.passkeys.rpID) }
        : {}),
      ...(body.passkeys.origin !== undefined
        ? { origin: body.passkeys.origin.map((entry) => assertValidPasskeyOrigin(entry, release)) }
        : {}),
    };
  }

  const basePasskeys = currentConfig.auth?.passkeys;
  const effectivePasskeysEnabled = nextAuth.passkeys?.enabled ?? Boolean(basePasskeys?.enabled);
  if (effectivePasskeysEnabled) {
    const rpName = (nextAuth.passkeys?.rpName !== undefined ? nextAuth.passkeys.rpName : basePasskeys?.rpName) ?? '';
    const rpID = (nextAuth.passkeys?.rpID !== undefined ? nextAuth.passkeys.rpID : basePasskeys?.rpID) ?? '';
    const origins = nextAuth.passkeys?.origin
      ?? (Array.isArray(basePasskeys?.origin) ? basePasskeys.origin : basePasskeys?.origin ? [basePasskeys.origin] : []);
    if (!rpName.trim() || !rpID.trim() || origins.length === 0) {
      throw new FlareBaseError(
        400,
        'Passkeys require RP Name, RP ID, and at least one allowed origin.',
        undefined,
        'validation-failed',
      );
    }
    if (release) {
      for (const origin of origins) {
        assertValidPasskeyOrigin(origin, true);
      }
    }
  }

  const nextOAuth: RuntimeOAuthSettingsData = {
    ...(existingOAuth.oauth ? { oauth: { ...existingOAuth.oauth } } : {}),
    ...(existingOAuth.oidc ? { oidc: { ...existingOAuth.oidc } } : {}),
    ...(existingOAuth.miniPrograms ? { miniPrograms: { ...existingOAuth.miniPrograms } } : {}),
  };

  let oauthTouched = false;

  if (body.oauth) {
    const oauthMap = { ...(nextOAuth.oauth ?? {}) };
    for (const [provider, creds] of Object.entries(body.oauth)) {
      if (!(BUILTIN_OAUTH_PROVIDERS as readonly string[]).includes(provider)) {
        throw new FlareBaseError(400, `Unknown OAuth provider '${provider}'.`, undefined, 'validation-failed');
      }
      const existingEffective = currentConfig.auth?.oauth?.[provider] as
        | { clientId?: string; clientSecret?: string }
        | undefined;
      const prevEntry = oauthMap[provider] ?? {
        ...(existingEffective?.clientId ? { clientId: existingEffective.clientId } : {}),
        ...(existingEffective?.clientSecret ? { clientSecret: existingEffective.clientSecret } : {}),
      };
      const nextEntry: { clientId?: string | null; clientSecret?: string | null } = { ...prevEntry };
      if (creds.clientId !== undefined) {
        nextEntry.clientId = normalizeNullableStringField(creds.clientId) ?? null;
      }
      if (creds.clientSecret !== undefined) {
        nextEntry.clientSecret = normalizeNullableStringField(creds.clientSecret) ?? null;
      }
      oauthMap[provider] = nextEntry;
    }
    nextOAuth.oauth = oauthMap;
    oauthTouched = true;
  }

  if (body.miniPrograms?.wechat) {
    const wc = body.miniPrograms.wechat;
    const prevWeChat = existingAuth.miniPrograms?.wechat ?? {};
    const nextPublicWeChat: { enabled?: boolean; appId?: string | null } = { ...prevWeChat };
    if (wc.enabled !== undefined) nextPublicWeChat.enabled = wc.enabled;
    if (wc.appId !== undefined) nextPublicWeChat.appId = normalizeNullableStringField(wc.appId) ?? null;
    nextAuth.miniPrograms = {
      ...(existingAuth.miniPrograms ?? {}),
      wechat: nextPublicWeChat,
    };

    if (wc.appSecret !== undefined) {
      nextOAuth.miniPrograms = {
        ...(nextOAuth.miniPrograms ?? {}),
        wechat: {
          ...(nextOAuth.miniPrograms?.wechat ?? {}),
          appSecret: normalizeNullableStringField(wc.appSecret) ?? null,
        },
      };
      oauthTouched = true;
    }
  }

  // Validate enabled OAuth providers against resulting credentials
  const resultingProviders = nextAuth.allowedOAuthProviders ?? currentConfig.auth?.allowedOAuthProviders ?? [];
  for (const provider of resultingProviders) {
    if (provider.startsWith('oidc:')) {
      const oidcSlug = provider.slice(5);
      const oidcEntry = nextOAuth.oidc?.[oidcSlug] ?? currentConfig.auth?.oauth?.oidc?.[oidcSlug];
      if (!oidcEntry?.clientId || !oidcEntry?.clientSecret || !oidcEntry?.issuer) {
        throw new FlareBaseError(
          400,
          `OIDC provider '${provider}' requires clientId, clientSecret, and issuer.`,
          undefined,
          'validation-failed',
        );
      }
      continue;
    }
    const baseCreds = currentConfig.auth?.oauth?.[provider] as
      | { clientId?: string; clientSecret?: string }
      | undefined;
    const runtimeCreds = nextOAuth.oauth?.[provider];
    const effectiveClientId = runtimeCreds && Object.hasOwn(runtimeCreds, 'clientId')
      ? runtimeCreds.clientId
      : baseCreds?.clientId;
    const effectiveClientSecret = runtimeCreds && Object.hasOwn(runtimeCreds, 'clientSecret')
      ? runtimeCreds.clientSecret
      : baseCreds?.clientSecret;
    if (!effectiveClientId?.trim() || !effectiveClientSecret?.trim()) {
      throw new FlareBaseError(
        400,
        `OAuth provider '${provider}' requires both Client ID and Client Secret when enabled.`,
        undefined,
        'validation-failed',
      );
    }
  }

  // Validate enabled WeChat Mini Program against resulting credentials
  const baseWeChat = currentConfig.auth?.miniPrograms?.wechat;
  const effectiveWeChatEnabled = nextAuth.miniPrograms?.wechat?.enabled ?? Boolean(baseWeChat?.enabled);
  if (effectiveWeChatEnabled) {
    const effectiveWeChatAppId = nextAuth.miniPrograms?.wechat && Object.hasOwn(nextAuth.miniPrograms.wechat, 'appId')
      ? nextAuth.miniPrograms.wechat.appId
      : baseWeChat?.appId;
    const effectiveWeChatSecret = nextOAuth.miniPrograms?.wechat && Object.hasOwn(nextOAuth.miniPrograms.wechat, 'appSecret')
      ? nextOAuth.miniPrograms.wechat.appSecret
      : baseWeChat?.appSecret;
    if (!effectiveWeChatAppId?.trim() || !effectiveWeChatSecret?.trim()) {
      throw new FlareBaseError(
        400,
        'WeChat Mini Program requires both AppID and AppSecret when enabled.',
        undefined,
        'validation-failed',
      );
    }
  }

  await saveRuntimeSetting(c.env, 'auth', nextAuth, false);
  if (oauthTouched || snapshot?.authOAuth !== undefined) {
    await saveRuntimeSetting(c.env, 'auth.oauth', nextOAuth, true);
  }

  return c.json(buildAuthSettingsResponse(c.env));
});

// DELETE /admin/api/data/auth/settings — reset runtime auth settings to config defaults
const adminResetAuthSettings = createRoute({
  operationId: 'adminResetAuthSettings',
  method: 'delete',
  path: '/auth/settings',
  tags: ['admin'],
  summary: 'Reset runtime auth settings to config defaults',
  responses: {
    200: { description: 'Reset auth settings', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminResetAuthSettings, async (c) => {
  await deleteRuntimeSettings(c.env, ['auth', 'auth.oauth']);
  return c.json({ ok: true, settings: buildAuthSettingsResponse(c.env) });
});

// ─── Email Templates API ───

function buildEmailTemplatesResponse(env: Env) {
  const config = parseConfig(env);
  const snapshot = getCachedRuntimeSettings(env);
  const emailConfig = config.email;
  return {
    source: snapshot?.emailTemplates ? ('runtime' as const) : ('config' as const),
    appName: emailConfig?.appName || 'FlareBase',
    defaultLocale: emailConfig?.defaultLocale || 'en',
    configured: Boolean(emailConfig?.provider),
    subjects: {
      verification: emailConfig?.subjects?.verification || null,
      passwordReset: emailConfig?.subjects?.passwordReset || null,
      magicLink: emailConfig?.subjects?.magicLink || null,
      emailOtp: emailConfig?.subjects?.emailOtp || null,
      emailChange: emailConfig?.subjects?.emailChange || null,
    },
    templates: {
      verification: emailConfig?.templates?.verification || null,
      passwordReset: emailConfig?.templates?.passwordReset || null,
      magicLink: emailConfig?.templates?.magicLink || null,
      emailOtp: emailConfig?.templates?.emailOtp || null,
      emailChange: emailConfig?.templates?.emailChange || null,
    },
  };
}

// GET /admin/api/data/email/templates — read email template/subject config
const adminGetEmailTemplates = createRoute({
  operationId: 'adminGetEmailTemplates',
  method: 'get',
  path: '/email/templates',
  tags: ['admin'],
  summary: 'Get email template and subject config',
  responses: {
    200: { description: 'Email template config', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetEmailTemplates, (c) => {
  try {
    return c.json(buildEmailTemplatesResponse(c.env));
  } catch {
    return c.json({
      source: 'config' as const,
      appName: 'FlareBase',
      defaultLocale: 'en',
      configured: false,
      subjects: { verification: null, passwordReset: null, magicLink: null, emailOtp: null, emailChange: null },
      templates: { verification: null, passwordReset: null, magicLink: null, emailOtp: null, emailChange: null },
    });
  }
});

const safeLocaleSchema = z.string()
  .regex(/^[A-Za-z0-9_-]{2,16}$/)
  .refine((v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype', 'Invalid locale key.');

const emailTemplatesUpdateSchema = z.strictObject({
  type: z.enum(EMAIL_TEMPLATE_TYPES).optional(),
  locale: safeLocaleSchema.optional(),
  subject: z.string().nullable().optional(),
  template: z.string().nullable().optional(),
  appName: z.string().nullable().optional(),
  defaultLocale: safeLocaleSchema.nullable().optional(),
  verifyUrl: z.string().nullable().optional(),
  resetUrl: z.string().nullable().optional(),
  magicLinkUrl: z.string().nullable().optional(),
  emailChangeUrl: z.string().nullable().optional(),
});

type EmailTemplatesUpdateInput = z.infer<typeof emailTemplatesUpdateSchema>;

function mergeLocalizedTemplateOverride(
  existing: string | Record<string, string> | null | undefined,
  locale: string,
  nextValue: string | null,
): string | Record<string, string> | null {
  if (locale === 'en' && (typeof existing === 'string' || existing === undefined || existing === null)) {
    return nextValue;
  }
  const map: Record<string, string> = typeof existing === 'object' && existing !== null
    ? { ...existing }
    : typeof existing === 'string'
      ? { en: existing }
      : {};
  if (nextValue === null) {
    delete map[locale];
    return Object.keys(map).length === 0 ? null : map;
  }
  map[locale] = nextValue;
  return map;
}

// PUT /admin/api/data/email/templates — save runtime email template overrides to D1
const adminUpdateEmailTemplates = createRoute({
  operationId: 'adminUpdateEmailTemplates',
  method: 'put',
  path: '/email/templates',
  tags: ['admin'],
  summary: 'Update runtime email templates',
  request: {
    body: {
      content: { 'application/json': { schema: emailTemplatesUpdateSchema } },
      required: true,
    },
  },
  responses: {
    200: { description: 'Updated email templates', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Validation error', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminUpdateEmailTemplates, async (c) => {
  const body = await c.req.json<EmailTemplatesUpdateInput>();
  const baseConfig = parseBaseConfig(c.env);
  const snapshot = await hydrateRuntimeSettings(c.env, { force: true });
  const prevTpl: RuntimeEmailTemplatesSettingsData = snapshot?.emailTemplates
    ? {
        ...snapshot.emailTemplates,
        subjects: snapshot.emailTemplates.subjects ? { ...snapshot.emailTemplates.subjects } : undefined,
        templates: snapshot.emailTemplates.templates ? { ...snapshot.emailTemplates.templates } : undefined,
      }
    : {};

  const normalizeEmailUrl = (value: string | null, field: string): string | null => {
    const normalized = normalizeNullableStringField(value);
    if (!normalized) return null;
    const hasCtrl = [...normalized].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f);
    if (hasCtrl || normalized.includes('\\')) {
      throw new FlareBaseError(400, `${field} contains disallowed characters.`, undefined, 'validation-failed');
    }
    if (normalized.startsWith('/')) {
      if (normalized.startsWith('//')) {
        throw new FlareBaseError(400, `${field} must not use protocol-relative URLs.`, undefined, 'validation-failed');
      }
      return normalized;
    }
    try {
      const parsed = new URL(normalized);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return normalized;
      }
    } catch {
      // fall through
    }
    throw new FlareBaseError(400, `${field} must be a relative '/' path or an http(s) URL.`, undefined, 'validation-failed');
  };

  if (body.appName !== undefined) prevTpl.appName = normalizeNullableStringField(body.appName) ?? null;
  if (body.defaultLocale !== undefined) {
    prevTpl.defaultLocale = normalizeNullableStringField(body.defaultLocale) ?? null;
  }
  if (body.verifyUrl !== undefined) prevTpl.verifyUrl = normalizeEmailUrl(body.verifyUrl, 'verifyUrl');
  if (body.resetUrl !== undefined) prevTpl.resetUrl = normalizeEmailUrl(body.resetUrl, 'resetUrl');
  if (body.magicLinkUrl !== undefined) {
    prevTpl.magicLinkUrl = normalizeEmailUrl(body.magicLinkUrl, 'magicLinkUrl');
  }
  if (body.emailChangeUrl !== undefined) {
    prevTpl.emailChangeUrl = normalizeEmailUrl(body.emailChangeUrl, 'emailChangeUrl');
  }

  if (body.type) {
    const type: EmailTemplateType = body.type;
    const locale = body.locale?.trim() || 'en';
    if (body.subject !== undefined) {
      const nextSubjects = { ...(prevTpl.subjects ?? {}) };
      const existingSubject = Object.hasOwn(nextSubjects, type)
        ? nextSubjects[type]
        : baseConfig.email?.subjects?.[type];
      const nextSubjectVal = body.subject === null ? null : body.subject;
      nextSubjects[type] = mergeLocalizedTemplateOverride(existingSubject, locale, nextSubjectVal);
      prevTpl.subjects = nextSubjects;
    }
    if (body.template !== undefined) {
      const nextTemplates = { ...(prevTpl.templates ?? {}) };
      const existingTemplate = Object.hasOwn(nextTemplates, type)
        ? nextTemplates[type]
        : baseConfig.email?.templates?.[type];
      const nextTemplateVal = body.template === null ? null : body.template;
      nextTemplates[type] = mergeLocalizedTemplateOverride(existingTemplate, locale, nextTemplateVal);
      prevTpl.templates = nextTemplates;
    }
  }

  await saveRuntimeSetting(c.env, 'email.templates', prevTpl, false);
  return c.json(buildEmailTemplatesResponse(c.env));
});

// DELETE /admin/api/data/email/templates — reset runtime email templates to config defaults
const adminResetEmailTemplates = createRoute({
  operationId: 'adminResetEmailTemplates',
  method: 'delete',
  path: '/email/templates',
  tags: ['admin'],
  summary: 'Reset runtime email templates to config defaults',
  responses: {
    200: { description: 'Reset email templates', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminResetEmailTemplates, async (c) => {
  await deleteRuntimeSettings(c.env, ['email.templates']);
  return c.json({ ok: true, ...buildEmailTemplatesResponse(c.env) });
});

// ─── Runtime Integrations Settings API (Email, Push, SMS, Captcha) ───

function buildIntegrationsResponse(env: Env) {
  const effectiveConfig = parseConfig(env);
  const baseConfig = parseBaseConfig(env);
  const snapshot = getCachedRuntimeSettings(env);

  // Email
  const emailRt = snapshot?.emailProvider;
  const emailSource: 'runtime' | 'config' | 'env' | 'none' = emailRt
    ? 'runtime'
    : baseConfig.email?.provider
      ? 'config'
      : (env.FLAREBASE_EMAIL_API_URL || env.FLAREBASE_EMAIL_CLOUDFLARE_API_TOKEN || env.FLAREBASE_EMAIL_CLOUDFLARE_ACCOUNT_ID)
        ? 'env'
        : 'none';
  const emailCfg = effectiveConfig.email;
  const effectiveEmailApiKey = emailCfg?.apiKey
    ?? env.FLAREBASE_EMAIL_API_KEY
    ?? env.FLAREBASE_EMAIL_CLOUDFLARE_API_TOKEN;

  // Push
  const pushRt = snapshot?.push?.fcm;
  const pushSource: 'runtime' | 'config' | 'env' | 'none' = pushRt
    ? 'runtime'
    : baseConfig.push?.fcm
      ? 'config'
      : env.PUSH_FCM_SERVICE_ACCOUNT
        ? 'env'
        : 'none';
  const pushCfg = effectiveConfig.push?.fcm;
  const hasPushServiceAccount = Boolean(
    pushRt?.serviceAccount
    || env.PUSH_FCM_SERVICE_ACCOUNT
    || pushCfg?.serviceAccount,
  );

  // SMS
  const smsRt = snapshot?.sms;
  const smsSource: 'runtime' | 'config' | 'env' | 'none' = smsRt
    ? 'runtime'
    : baseConfig.sms?.provider
      ? 'config'
      : env.FLAREBASE_SMS_API_URL
        ? 'env'
        : 'none';
  const smsCfg = effectiveConfig.sms;

  // Captcha
  const captchaRt = snapshot?.captcha;
  const captchaSource: 'runtime' | 'config' | 'env' | 'none' = captchaRt
    ? 'runtime'
    : baseConfig.captcha
      ? 'config'
      : (env.CAPTCHA_SITE_KEY || env.TURNSTILE_SECRET || env.CAPTCHA_HOSTNAMES)
        ? 'env'
        : 'none';
  const baseOrMergedCaptcha = typeof effectiveConfig.captcha === 'object' && effectiveConfig.captcha !== null
    ? effectiveConfig.captcha
    : undefined;
  const captchaEnabled = captchaRt?.enabled !== undefined
    ? captchaRt.enabled
    : Boolean(effectiveConfig.captcha);
  const captchaSiteKey = captchaRt?.siteKey
    ?? env.CAPTCHA_SITE_KEY
    ?? baseOrMergedCaptcha?.siteKey
    ?? null;
  const captchaHostnames = captchaRt?.hostnames
    ?? baseOrMergedCaptcha?.hostnames
    ?? (env.CAPTCHA_HOSTNAMES ? env.CAPTCHA_HOSTNAMES.split(',').map((h) => h.trim()).filter(Boolean) : []);
  const captchaTimeout = captchaRt?.siteverifyTimeout
    ?? baseOrMergedCaptcha?.siteverifyTimeout
    ?? null;
  const hasCaptchaSecret = Boolean(
    captchaRt?.secretKey
    || env.TURNSTILE_SECRET
    || (effectiveConfig.release !== true && baseOrMergedCaptcha?.secretKey),
  );

  return {
    email: {
      source: emailSource,
      provider: emailCfg?.provider ?? null,
      from: emailCfg?.from ?? null,
      appName: emailCfg?.appName ?? null,
      domain: emailCfg?.domain ?? null,
      region: emailCfg?.region ?? null,
      accountId: emailCfg?.accountId ?? env.FLAREBASE_EMAIL_CLOUDFLARE_ACCOUNT_ID ?? null,
      binding: emailCfg?.binding ?? env.FLAREBASE_EMAIL_CLOUDFLARE_BINDING ?? null,
      hasApiKey: Boolean(effectiveEmailApiKey),
    },
    push: {
      source: pushSource,
      fcm: {
        projectId: pushCfg?.projectId ?? null,
        hasServiceAccount: hasPushServiceAccount,
      },
    },
    sms: {
      source: smsSource,
      provider: smsCfg?.provider ?? null,
      from: smsCfg?.from ?? null,
      hasAccountSid: Boolean(smsCfg?.accountSid),
      hasAuthToken: Boolean(smsCfg?.authToken),
      hasApiKey: Boolean(smsCfg?.apiKey),
      hasApiSecret: Boolean(smsCfg?.apiSecret),
    },
    captcha: {
      source: captchaSource,
      enabled: captchaEnabled,
      siteKey: captchaSiteKey,
      hostnames: captchaHostnames,
      siteverifyTimeout: captchaTimeout,
      hasSecretKey: hasCaptchaSecret,
    },
  };
}

// GET /admin/api/data/settings/integrations — read masked integration settings
const adminGetIntegrationsSettings = createRoute({
  operationId: 'adminGetIntegrationsSettings',
  method: 'get',
  path: '/settings/integrations',
  tags: ['admin'],
  summary: 'Get runtime integration settings (email, push, sms, captcha)',
  responses: {
    200: { description: 'Integration settings', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetIntegrationsSettings, (c) => {
  return c.json(buildIntegrationsResponse(c.env));
});

const integrationsUpdateSchema = z.strictObject({
  email: z.strictObject({
    provider: z.enum(['resend', 'sendgrid', 'mailgun', 'ses', 'cloudflare']).nullable().optional(),
    from: z.string().nullable().optional(),
    appName: z.string().nullable().optional(),
    apiKey: z.string().nullable().optional(),
    domain: z.string().nullable().optional(),
    region: z.string().nullable().optional(),
    accountId: z.string().nullable().optional(),
    binding: z.string().nullable().optional(),
  }).optional(),
  push: z.strictObject({
    fcm: z.strictObject({
      projectId: z.string().nullable().optional(),
      serviceAccount: z.string().nullable().optional(),
    }).optional(),
  }).optional(),
  sms: z.strictObject({
    provider: z.enum(['twilio', 'messagebird', 'vonage']).nullable().optional(),
    from: z.string().nullable().optional(),
    accountSid: z.string().nullable().optional(),
    authToken: z.string().nullable().optional(),
    apiKey: z.string().nullable().optional(),
    apiSecret: z.string().nullable().optional(),
  }).optional(),
  captcha: z.strictObject({
    enabled: z.boolean().optional(),
    siteKey: z.string().nullable().optional(),
    secretKey: z.string().nullable().optional(),
    hostnames: z.array(z.string()).max(10).optional(),
    siteverifyTimeout: z.number().int().min(250).max(30_000).nullable().optional(),
  }).optional(),
});

type IntegrationsUpdateInput = z.infer<typeof integrationsUpdateSchema>;

// PUT /admin/api/data/settings/integrations — update encrypted integration settings in D1
const adminUpdateIntegrationsSettings = createRoute({
  operationId: 'adminUpdateIntegrationsSettings',
  method: 'put',
  path: '/settings/integrations',
  tags: ['admin'],
  summary: 'Update runtime integration settings',
  request: {
    body: {
      content: { 'application/json': { schema: integrationsUpdateSchema } },
      required: true,
    },
  },
  responses: {
    200: { description: 'Updated integration settings', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Validation error', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminUpdateIntegrationsSettings, async (c) => {
  const body = await c.req.json<IntegrationsUpdateInput>();
  const effectiveConfig = parseConfig(c.env);
  const snapshot = await hydrateRuntimeSettings(c.env, { force: true });

  let nextEmailProvider: RuntimeEmailProviderSettingsData | null = null;
  if (body.email) {
    const prev = snapshot?.emailProvider ?? {};
    const next: RuntimeEmailProviderSettingsData = { ...prev };
    if (body.email.provider !== undefined) next.provider = body.email.provider;
    if (body.email.from !== undefined) next.from = normalizeNullableStringField(body.email.from) ?? null;
    if (body.email.appName !== undefined) next.appName = normalizeNullableStringField(body.email.appName) ?? null;
    if (body.email.apiKey !== undefined) next.apiKey = normalizeNullableStringField(body.email.apiKey) ?? null;
    if (body.email.domain !== undefined) next.domain = normalizeNullableStringField(body.email.domain) ?? null;
    if (body.email.region !== undefined) next.region = normalizeNullableStringField(body.email.region) ?? null;
    if (body.email.accountId !== undefined) next.accountId = normalizeNullableStringField(body.email.accountId) ?? null;
    if (body.email.binding !== undefined) next.binding = normalizeNullableStringField(body.email.binding) ?? null;

    const effectiveProvider = Object.hasOwn(next, 'provider') ? next.provider : effectiveConfig.email?.provider;
    const effectiveFrom = Object.hasOwn(next, 'from') ? next.from : effectiveConfig.email?.from;
    const effectiveApiKey = Object.hasOwn(next, 'apiKey') ? next.apiKey : effectiveConfig.email?.apiKey;
    const effectiveDomain = Object.hasOwn(next, 'domain') ? next.domain : effectiveConfig.email?.domain;
    const effectiveRegion = Object.hasOwn(next, 'region') ? next.region : effectiveConfig.email?.region;

    if (effectiveProvider) {
      if (!effectiveFrom?.trim()) {
        throw new FlareBaseError(400, 'Email provider requires a "from" sender address.', undefined, 'validation-failed');
      }
      if (effectiveProvider !== 'cloudflare' && !effectiveApiKey?.trim()) {
        throw new FlareBaseError(400, `Email provider '${effectiveProvider}' requires an API key.`, undefined, 'validation-failed');
      }
      if (effectiveProvider === 'mailgun' && !effectiveDomain?.trim()) {
        throw new FlareBaseError(400, 'Mailgun email provider requires a domain.', undefined, 'validation-failed');
      }
      if (effectiveProvider === 'ses' && !effectiveRegion?.trim()) {
        throw new FlareBaseError(400, 'SES email provider requires a region.', undefined, 'validation-failed');
      }
    }
    nextEmailProvider = next;
  }

  let nextPush: RuntimePushSettingsData | null = null;
  if (body.push?.fcm) {
    const prev = snapshot?.push?.fcm ?? {};
    const nextFcm: NonNullable<RuntimePushSettingsData['fcm']> = { ...prev };
    if (body.push.fcm.projectId !== undefined) {
      nextFcm.projectId = normalizeNullableStringField(body.push.fcm.projectId) ?? null;
    }
    if (body.push.fcm.serviceAccount !== undefined) {
      const normalizedSa = normalizeNullableStringField(body.push.fcm.serviceAccount) ?? null;
      if (normalizedSa !== null) {
        let parsedSa: unknown;
        try {
          parsedSa = JSON.parse(normalizedSa);
        } catch {
          throw new FlareBaseError(400, 'FCM service account must be valid JSON.', undefined, 'validation-failed');
        }
        const saObj = parsedSa as Record<string, unknown> | null;
        if (
          !saObj
          || typeof saObj !== 'object'
          || Array.isArray(saObj)
          || typeof saObj.client_email !== 'string'
          || !saObj.client_email.trim()
          || typeof saObj.private_key !== 'string'
          || !saObj.private_key.trim()
        ) {
          throw new FlareBaseError(
            400,
            'FCM service account JSON must include non-empty client_email and private_key strings.',
            undefined,
            'validation-failed',
          );
        }
      }
      nextFcm.serviceAccount = normalizedSa;
    }
    nextPush = { fcm: nextFcm };
  }

  let nextSms: RuntimeSmsSettingsData | null = null;
  if (body.sms) {
    const prev = snapshot?.sms ?? {};
    const next: RuntimeSmsSettingsData = { ...prev };
    if (body.sms.provider !== undefined) next.provider = body.sms.provider;
    if (body.sms.from !== undefined) next.from = normalizeNullableStringField(body.sms.from) ?? null;
    if (body.sms.accountSid !== undefined) next.accountSid = normalizeNullableStringField(body.sms.accountSid) ?? null;
    if (body.sms.authToken !== undefined) next.authToken = normalizeNullableStringField(body.sms.authToken) ?? null;
    if (body.sms.apiKey !== undefined) next.apiKey = normalizeNullableStringField(body.sms.apiKey) ?? null;
    if (body.sms.apiSecret !== undefined) next.apiSecret = normalizeNullableStringField(body.sms.apiSecret) ?? null;

    const effectiveProvider = Object.hasOwn(next, 'provider') ? next.provider : effectiveConfig.sms?.provider;
    const effectiveFrom = Object.hasOwn(next, 'from') ? next.from : effectiveConfig.sms?.from;
    const effectiveSid = Object.hasOwn(next, 'accountSid') ? next.accountSid : effectiveConfig.sms?.accountSid;
    const effectiveToken = Object.hasOwn(next, 'authToken') ? next.authToken : effectiveConfig.sms?.authToken;
    const effectiveApiKey = Object.hasOwn(next, 'apiKey') ? next.apiKey : effectiveConfig.sms?.apiKey;
    const effectiveApiSecret = Object.hasOwn(next, 'apiSecret') ? next.apiSecret : effectiveConfig.sms?.apiSecret;

    if (effectiveProvider) {
      if (!effectiveFrom?.trim()) {
        throw new FlareBaseError(400, 'SMS provider requires a "from" phone number.', undefined, 'validation-failed');
      }
      if (effectiveProvider === 'twilio' && (!effectiveSid?.trim() || !effectiveToken?.trim())) {
        throw new FlareBaseError(400, 'Twilio requires both Account SID and Auth Token.', undefined, 'validation-failed');
      }
      if (effectiveProvider === 'messagebird' && !effectiveApiKey?.trim()) {
        throw new FlareBaseError(400, 'MessageBird requires an API key.', undefined, 'validation-failed');
      }
      if (effectiveProvider === 'vonage' && (!effectiveApiKey?.trim() || !effectiveApiSecret?.trim())) {
        throw new FlareBaseError(400, 'Vonage requires both API key and API secret.', undefined, 'validation-failed');
      }
    }
    nextSms = next;
  }

  let nextCaptcha: RuntimeCaptchaSettingsData | null = null;
  if (body.captcha) {
    const prev = snapshot?.captcha ?? {};
    const next: RuntimeCaptchaSettingsData = { ...prev };
    if (body.captcha.enabled !== undefined) next.enabled = body.captcha.enabled;
    if (body.captcha.siteKey !== undefined) {
      next.siteKey = normalizeNullableStringField(body.captcha.siteKey) ?? null;
    }
    if (body.captcha.secretKey !== undefined) {
      next.secretKey = normalizeNullableStringField(body.captcha.secretKey) ?? null;
    }
    if (body.captcha.hostnames !== undefined) {
      next.hostnames = body.captcha.hostnames.map(normalizeCaptchaHostnameInput);
    }
    if (body.captcha.siteverifyTimeout !== undefined) {
      next.siteverifyTimeout = body.captcha.siteverifyTimeout;
    }

    const baseCaptchaObj = typeof effectiveConfig.captcha === 'object' && effectiveConfig.captcha !== null
      ? effectiveConfig.captcha
      : undefined;
    const effectiveEnabled = next.enabled !== undefined ? next.enabled : Boolean(effectiveConfig.captcha);
    if (effectiveEnabled) {
      const effectiveSiteKey = Object.hasOwn(next, 'siteKey')
        ? next.siteKey
        : (c.env.CAPTCHA_SITE_KEY ?? baseCaptchaObj?.siteKey);
      const effectiveSecretKey = Object.hasOwn(next, 'secretKey')
        ? next.secretKey
        : (c.env.TURNSTILE_SECRET ?? (effectiveConfig.release !== true ? baseCaptchaObj?.secretKey : undefined));
      if (!effectiveSiteKey?.trim() || !effectiveSecretKey?.trim()) {
        throw new FlareBaseError(
          400,
          'CAPTCHA requires both Site Key and Secret Key when enabled.',
          undefined,
          'validation-failed',
        );
      }
      if (effectiveConfig.release === true) {
        const baseHostnames = Array.isArray(baseCaptchaObj?.hostnames) ? baseCaptchaObj.hostnames : [];
        const envHostnames = c.env.CAPTCHA_HOSTNAMES
          ? c.env.CAPTCHA_HOSTNAMES.split(',').map((h: string) => h.trim()).filter(Boolean)
          : [];
        const effectiveHostnames = Array.isArray(next.hostnames) ? next.hostnames : [...baseHostnames, ...envHostnames];
        if (effectiveHostnames.length === 0) {
          throw new FlareBaseError(
            400,
            'CAPTCHA requires at least one hostname when enabled in release mode.',
            undefined,
            'validation-failed',
          );
        }
      }
    }
    nextCaptcha = next;
  }

  if (nextEmailProvider) await saveRuntimeSetting(c.env, 'email.provider', nextEmailProvider, true);
  if (nextPush) {
    await saveRuntimeSetting(c.env, 'push', nextPush, true);
    clearFcmAccessTokenCache();
  }
  if (nextSms) await saveRuntimeSetting(c.env, 'sms', nextSms, true);
  if (nextCaptcha) await saveRuntimeSetting(c.env, 'captcha', nextCaptcha, true);

  return c.json(buildIntegrationsResponse(c.env));
});

// DELETE /admin/api/data/settings/integrations — reset integration runtime overrides
const adminResetIntegrationsSettings = createRoute({
  operationId: 'adminResetIntegrationsSettings',
  method: 'delete',
  path: '/settings/integrations',
  tags: ['admin'],
  summary: 'Reset runtime integration settings to defaults',
  request: {
    query: z.object({
      section: z.enum(['email', 'push', 'sms', 'captcha']).optional(),
    }),
  },
  responses: {
    200: { description: 'Reset integration settings', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminResetIntegrationsSettings, async (c) => {
  const section = c.req.query('section');
  const keysToDelete = section === 'email'
    ? (['email.provider'] as const)
    : section === 'push'
      ? (['push'] as const)
      : section === 'sms'
        ? (['sms'] as const)
        : section === 'captcha'
          ? (['captcha'] as const)
          : (['email.provider', 'push', 'sms', 'captcha'] as const);
  await deleteRuntimeSettings(c.env, keysToDelete);
  if (!section || section === 'push') {
    clearFcmAccessTokenCache();
  }
  return c.json({ ok: true, ...buildIntegrationsResponse(c.env) });
});

// ─── User Create / Delete / MFA (Admin JWT proxied from admin-auth) ───

// POST /admin/api/data/users — create a new user
const adminCreateUser = createRoute({
  operationId: 'adminCreateUser',
  method: 'post',
  path: '/users',
  tags: ['admin'],
  summary: 'Create a new user',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            email: z.string(),
            password: z.string(),
            displayName: z.string().optional(),
            role: z.string().optional(),
          }).passthrough(),
        },
      },
      required: true,
    },
  },
  responses: {
    201: { description: 'User created', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    409: { description: 'Conflict', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminCreateUser, async (c) => {
  const body = await c.req.json<{ email: string; password: string; displayName?: string; role?: string }>();
  if (!body.email || !body.password) throw new FlareBaseError(400, 'Email and password are required.', undefined, 'validation-failed');
  body.email = body.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
  if (body.password.length < 8) throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
  if (body.password.length > 256) throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
  body.role = normalizeOptionalRole(body.role);
  if (body.displayName && body.displayName.length > 200) throw new FlareBaseError(400, 'Display name must not exceed 200 characters.', undefined, 'display-name-too-long');

  await getAuthDb(c).ensureAuthSchema();
  const user = await createManagedAdminUser(
    getAuthDb(c),
    {
      userId: generateId(),
      email: body.email,
      passwordHash: await hashPassword(body.password),
      displayName: body.displayName,
      role: body.role || 'user',
      verified: true,
    },
    {
      executionCtx: requireRequestBackground(c),
      kv: getInternalKv(c.env),
    },
  );

  return c.json({ user: authView.sanitizeUser(user, { includeAppMetadata: true }) }, 201);
});

// DELETE /admin/api/data/users/:id — delete a user completely
const adminDeleteUser = createRoute({
  operationId: 'adminDeleteUser',
  method: 'delete',
  path: '/users/{id}',
  tags: ['admin'],
  summary: 'Delete a user completely',
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: { description: 'User deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminDeleteUser, async (c) => {
  const userId = c.req.param('id')!;
  await getAuthDb(c).ensureAuthSchema();
  const deleted = await deleteManagedAdminUser(getAuthDb(c), userId, {
    executionCtx: requireRequestBackground(c),
    kv: getInternalKv(c.env),
  });
  if (!deleted) {
    return c.json({ code: 404, message: 'User not found.' }, 404);
  }

  return c.json({ ok: true });
});

// DELETE /admin/api/data/users/:id/mfa — disable MFA for a user
const adminDeleteUserMfa = createRoute({
  operationId: 'adminDeleteUserMfa',
  method: 'delete',
  path: '/users/{id}/mfa',
  tags: ['admin'],
  summary: 'Disable MFA for a user',
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: { description: 'MFA disabled', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminDeleteUserMfa, async (c) => {
  const userId = c.req.param('id')!;
  await getAuthDb(c).disableMfa(userId);
  return c.json({ ok: true, message: 'MFA disabled.' });
});

// POST /admin/api/data/users/:id/send-password-reset — send password reset email for a user
const adminSendPasswordReset = createRoute({
  operationId: 'adminSendPasswordReset',
  method: 'post',
  path: '/users/{id}/send-password-reset',
  tags: ['admin'],
  summary: 'Send password reset email for a user',
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: { description: 'Reset email sent', content: { 'application/json': { schema: jsonResponseSchema } } },
    404: { description: 'User not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminSendPasswordReset, async (c) => {
  const userId = c.req.param('id')!;
  const user = await getAuthDb(c).getUserById(userId);
  if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
  if (!user.email) throw new FlareBaseError(400, 'User has no email address.', undefined, 'validation-failed');

  // Create email token in D1
  const token = generateId();
  const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString(); // 1 hour
  await getAuthDb(c).replaceEmailToken({
    token,
    userId,
    type: 'password-reset',
    expiresAt,
  });

  const delivered = await dispatchAdminPasswordResetEmail(
    c.env,
    getRequestBackground(c) ?? { waitUntil: () => {} },
    user,
    token,
    c.req.header('x-flarebase-locale') || c.req.header('accept-language'),
  );

  const body = { ok: true, message: 'Password reset token created.' };
  const debug = parseConfig(c.env).release !== true && mayReturnAuthDebugSecret(c.env, c.req.raw, !delivered);
  return c.json(debug ? { ...body, token } : body);
});

// ─── Storage Upload (Admin JWT) ───

// POST /admin/api/data/storage/buckets/:name/upload — upload file to R2
const adminUploadFile = createRoute({
  operationId: 'adminUploadFile',
  method: 'post',
  path: '/storage/buckets/{name}/upload',
  tags: ['admin'],
  summary: 'Upload file to R2 storage',
  request: {
    params: z.object({ name: z.string() }),
    body: {
      content: { 'multipart/form-data': { schema: z.object({}).passthrough() } },
      required: true,
    },
  },
  responses: {
    201: { description: 'File uploaded', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Bucket not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminUploadFile, async (c) => {
  const bucketName = c.req.param('name')!;
  requireAdminStorageBucket(c.env, bucketName);

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    throw new FlareBaseError(400, 'Expected multipart/form-data request body.', undefined, 'validation-failed');
  }
  const file = formData.get('file') as File | null;
  if (!file) throw new FlareBaseError(400, 'No file provided. Use "file" form field.', undefined, 'validation-failed');

  const key = (formData.get('key') as string) || file.name;
  if (!key) throw new FlareBaseError(400, 'File key is required.', undefined, 'validation-failed');
  validateStorageKey(key);
  const contentType = normalizeStorageContentType(file.type);

  const fullKey = `${bucketName}/${key}`;
  const result = await getObjectStorage(c.env).put(fullKey, file.stream(), {
    httpMetadata: { contentType },
    customMetadata: { uploadedBy: 'admin', originalName: file.name },
  });

  if (!result) throw new FlareBaseError(500, 'Failed to upload file to R2.', undefined, 'internal-error');

  return c.json({
    ok: true,
    key,
    size: file.size,
    contentType,
  }, 201);
});

// ─── Push Management (Admin JWT) ───

// GET /admin/api/data/push/tokens — list push tokens for a user
const adminGetPushTokens = createRoute({
  operationId: 'adminGetPushTokens',
  method: 'get',
  path: '/push/tokens',
  tags: ['admin'],
  summary: 'List push tokens for a user',
  responses: {
    200: { description: 'Push tokens', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

function maskPushToken(token: unknown): string {
  if (typeof token !== 'string' || token.length === 0) return '****';
  if (token.length <= 12) return '****';
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

api.openapi(adminGetPushTokens, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const userId = c.req.query('userId');
  if (!userId) throw new FlareBaseError(400, 'userId query parameter is required.', undefined, 'validation-failed');
  const devices = await getAuthDb(c).getDevicesForUser(userId);
  return c.json({
    items: devices.map((device) => ({
      ...device,
      token: maskPushToken(device.token),
    })),
  });
});

// GET /admin/api/data/push/logs — get push notification logs
const adminGetPushLogs = createRoute({
  operationId: 'adminGetPushLogs',
  method: 'get',
  path: '/push/logs',
  tags: ['admin'],
  summary: 'Get push notification logs',
  responses: {
    200: { description: 'Push logs', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminGetPushLogs, async (c) => {
  const userId = c.req.query('userId');
  const limit = parseInt(c.req.query('limit') || '50', 10);

  if (userId) {
    const logs = await getPushLogs(requireInternalKv(c.env), userId, limit);
    return c.json({ items: logs });
  }

  // List all recent push logs across all users
  const kv = requireInternalKv(c.env);
  const result = await kv.list({ prefix: 'push:log:', limit: Math.min(limit, 200) });
  const fetched = await mapWithConcurrency(
    result.keys,
    KV_READ_CONCURRENCY,
    (key) => kv.getJson(key),
  );
  const items: Array<Record<string, unknown>> = fetched.filter(
    (raw): raw is Record<string, unknown> => Boolean(raw),
  );
  return c.json({ items });
});

// POST /admin/api/data/push/test-send — test send push notification
const adminTestPushSend = createRoute({
  operationId: 'adminTestPushSend',
  method: 'post',
  path: '/push/test-send',
  tags: ['admin'],
  summary: 'Test send push notification',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            userId: z.string(),
            title: z.string(),
            body: z.string(),
            data: z.record(z.string(), z.string()).optional(),
          }).passthrough(),
        },
      },
      required: true,
    },
  },
  responses: {
    200: { description: 'Push sent', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'No tokens', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

api.openapi(adminTestPushSend, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const body = await c.req.json<{ userId: string; title: string; body: string; data?: Record<string, string> }>();
  if (!body.userId || !body.title) throw new FlareBaseError(400, 'userId and title are required.', undefined, 'validation-failed');

  const devices = await getAuthDb(c).getDevicesForUser(body.userId);
  if (devices.length === 0) throw new FlareBaseError(404, 'No push tokens registered for this user.', undefined, 'not-found');

  // Forward to internal push send logic via the push route
  const config = parseConfig(c.env);
  if (!config.push?.fcm) throw new FlareBaseError(400, 'Push notifications not configured. Set push.fcm in config.', undefined, 'feature-not-enabled');

  const { storePushLog } = await import('../lib/push-token.js');
  const provider = getPushSender(config.push, c.env);
  if (!provider) throw new FlareBaseError(400, 'Push provider could not be initialized. Check push.fcm config and PUSH_FCM_SERVICE_ACCOUNT env.', undefined, 'internal-error');

  let sent = 0;
  let failed = 0;

  const results = await mapSettledWithConcurrency(
    devices,
    FCM_SEND_CONCURRENCY,
    (device) => provider.send({
      token: device.token,
      platform: device.platform,
      payload: {
        title: body.title,
        body: body.body,
        data: body.data,
      },
    }),
  );
  for (const settled of results) {
    if (settled.status === 'fulfilled') sent++;
    else failed++;
  }

  await storePushLog(requireInternalKv(c.env), body.userId, {
    sentAt: new Date().toISOString(),
    userId: body.userId,
    platform: 'admin-test',
    status: failed === 0 ? 'sent' : 'failed',
  });

  return c.json({ ok: true, sent, failed, total: devices.length });
});

// ─── Admin Account Management ───

// GET /admin/api/data/admins — list all admin accounts
const adminListAdmins = createRoute({
  operationId: 'adminListAdmins',
  method: 'get',
  path: '/admins',
  tags: ['admin'],
  summary: 'List admin accounts',
  responses: {
    200: { description: 'Admin list', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminListAdmins, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const admins = await getAuthDb(c).listAdmins();
  return c.json({ admins });
});

// POST /admin/api/data/admins — create a new admin account
const adminCreateAdmin = createRoute({
  operationId: 'adminCreateAdmin',
  method: 'post',
  path: '/admins',
  tags: ['admin'],
  summary: 'Create an admin account',
  request: {
    body: {
      content: { 'application/json': { schema: z.object({ email: z.string().email(), password: z.string().min(8).max(256) }) } },
      required: true,
    },
  },
  responses: {
    200: { description: 'Admin created', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminCreateAdmin, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const body = await c.req.json<{ email: string; password: string }>();
  const email = body.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
  }
  if (body.password.length > 256) {
    throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
  }

  const existing = await getAuthDb(c).getAdminByEmail(email);
  if (existing) {
    return c.json({ code: 409, message: 'An admin with this email already exists' }, 409);
  }

  const id = generateId();
  const hash = await hashPassword(body.password);
  await getAuthDb(c).createAdmin(id, email, hash);
  return c.json({ id, email });
});

// DELETE /admin/api/data/admins/:id — delete an admin account
const adminDeleteAdmin = createRoute({
  operationId: 'adminDeleteAdmin',
  method: 'delete',
  path: '/admins/{id}',
  tags: ['admin'],
  summary: 'Delete an admin account',
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: { description: 'Admin deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminDeleteAdmin, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const id = c.req.param('id')!;
  const currentAdminId = (c as unknown as { get(key: string): string }).get('adminId');

  if (id === currentAdminId) {
    return c.json({ code: 403, message: 'Cannot delete your own admin account' }, 403);
  }

  const admins = await getAuthDb(c).listAdmins();
  if (admins.length <= 1) {
    return c.json({ code: 403, message: 'Cannot delete the last admin account' }, 403);
  }

  const deleted = await getAuthDb(c).deleteAdmin(id);
  if (!deleted) {
    return c.json({ code: 403, message: 'Cannot delete the last admin account' }, 403);
  }
  return c.json({ success: true });
});

// PUT /admin/api/data/admins/:id/password — change admin password
const adminChangePassword = createRoute({
  operationId: 'adminChangePassword',
  method: 'put',
  path: '/admins/{id}/password',
  tags: ['admin'],
  summary: 'Change admin password',
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: { 'application/json': { schema: z.object({ password: z.string().min(8).max(256) }) } },
      required: true,
    },
  },
  responses: {
    200: { description: 'Password updated', content: { 'application/json': { schema: jsonResponseSchema } } },
  },
});

api.openapi(adminChangePassword, async (c) => {
  await getAuthDb(c).ensureAuthSchema();
  const id = c.req.param('id')!;
  const body = await c.req.json<{ password: string }>();
  if (body.password.length > 256) {
    throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
  }
  const hash = await hashPassword(body.password);
  await getAuthDb(c).updateAdminPassword(id, hash);
  return c.json({ success: true });
});

// Mount JWT-protected sub-app under /data/
adminRoute.route('/data', api);
