import { getRateLimitCeiling } from '../lib/worker-bindings.js';
import type { MiddlewareHandler } from 'hono';
import type { Env } from '../types.js';
import type { FlareBaseConfig } from '@flarebase/shared';
import {
  buildKeymap,
  extractBearerToken,
  extractServiceKeyHeader,
  resolveAdminDataScope,
  validateKey,
  type ConstraintContext,
  type ScopeString,
} from '../lib/service-key.js';
import { parseConfig } from '../lib/runtime-config.js';
import { counter } from '../lib/rate-limit-counter.js';
import { getTrustedClientIp } from '../lib/client-ip.js';
import { isAdminEnabled } from '../lib/admin-routing.js';
import { resolveFrontendAssetPath } from '../lib/frontend-assets.js';
import { normalizeFrontendMountPath } from '../lib/frontend-config.js';
import { matchRoute, usesCustomBearerAuth } from '../lib/functions.js';
import { verifyAccessToken } from '../lib/jwt.js';

export { counter, FixedWindowCounter } from '../lib/rate-limit-counter.js';

type HonoEnv = { Bindings: Env };

/**
 * Rate Limiting middleware — 2-layer architecture.
 *
 * Layer 1: Software counter (per-isolate FixedWindowCounter)
 *   - Reads limits from the bundled runtime config (user-configurable)
 *   - Falls back to sensible defaults if config is not set
 *
 * Layer 2: Cloudflare Rate Limiting Binding (ceiling safety net)
 *   - All Bindings set to 10,000,000/60s in wrangler.toml
 *   - Catches cases where isolate restarts reset software counters
 *   - Wrangler emulates the binding in development
 *
 * Groups handled here:
 *   - `global`      — API/control routes (last-resort safety net)
 *   - `db` — /api/db/* table CRUD
 *   - `storage`     — /api/storage/*
 *   - `functions`   — /api/functions/*
 *
 * Auth-specific groups (auth, authSignin, authSignup) are applied
 * directly in auth routes using the exported counter and helpers.
 *
 * Valid Service Key requests bypass app-level rate limits entirely.
 */

// ─── Defaults (used when config.rateLimiting is not set) ───

export const RATE_LIMIT_DEFAULTS: Record<string, { requests: number; windowSec: number }> = {
  global:      { requests: 10_000_000, windowSec: 60 },
  db:          { requests: 100,        windowSec: 60 },
  storage:     { requests: 50,         windowSec: 60 },
  functions:   { requests: 50,         windowSec: 60 },
  auth:        { requests: 30,         windowSec: 60 },
  authSignin:  { requests: 10,         windowSec: 60 },
  authSignup:  { requests: 10,         windowSec: 60 },
  events:      { requests: 100,        windowSec: 60 },
  realtime:    { requests: 120,        windowSec: 60 },
};

// Dev mode defaults: significantly higher to accommodate React strict mode double-rendering,
// hot-reload page refreshes, onSnapshot polling, and multi-client testing during development.
export const RATE_LIMIT_DEV_DEFAULTS: Record<string, { requests: number; windowSec: number }> = {
  global:      { requests: 10_000_000, windowSec: 60 },
  db:          { requests: 5000,       windowSec: 60 },
  storage:     { requests: 1000,       windowSec: 60 },
  functions:   { requests: 1000,       windowSec: 60 },
  auth:        { requests: 500,        windowSec: 60 },
  authSignin:  { requests: 100,        windowSec: 60 },
  authSignup:  { requests: 100,        windowSec: 60 },
  events:      { requests: 5000,       windowSec: 60 },
  realtime:    { requests: 5000,       windowSec: 60 },
};

// ─── Window parser ───

/** Parse window string ('60s', '5m', '1h') or number (seconds) to seconds */
export function parseWindow(window: string | number): number {
  if (typeof window === 'number') return window > 0 ? window : 60;
  const match = window.match(/^(\d+)(s|m|h)$/);
  if (!match) return 60; // fallback
  const value = parseInt(match[1], 10);
  switch (match[2]) {
    case 's': return value;
    case 'm': return value * 60;
    case 'h': return value * 3600;
    default:  return 60;
  }
}

// ─── Helpers ───

/** Get config-based limit for a group, with fallback to defaults.
 * In dev mode (release !== true), uses relaxed defaults to avoid
 * rate limiting during development with hot-reload and strict mode. */
export function getLimit(
  config: FlareBaseConfig | undefined,
  group: string,
): { requests: number; windowSec: number } {
  const rl = config?.rateLimiting;
  if (rl) {
    const configGroup = rl[group as keyof typeof rl];
    if (configGroup?.requests != null && configGroup?.window) {
      return {
        requests: configGroup.requests,
        windowSec: parseWindow(configGroup.window),
      };
    }
  }
  const isDevMode = config?.release !== true;
  const defaults = isDevMode ? RATE_LIMIT_DEV_DEFAULTS : RATE_LIMIT_DEFAULTS;
  return defaults[group] ?? { requests: 10_000_000, windowSec: 60 };
}

const RATE_LIMITED_CONTROL_PATHS = [
  '/api',
  '/admin/api',
  '/internal',
  '/.well-known',
  '/cdn-cgi',
] as const;

function isPathAtOrBelow(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Static bytes must not consume the API-wide per-IP budget. A single frontend
 * cold load can request hundreds of immutable chunks, and charging those
 * requests to `global` lets ordinary page loads starve auth/API traffic.
 *
 * Only GET/HEAD requests that are actually owned by the configured frontend or
 * the built-in admin/harness asset mounts bypass the limiter. API, admin API,
 * internal, metadata, and Cloudflare control paths always remain limited.
 */
export function isRateLimitExemptStaticRequest(
  path: string,
  options: {
    method?: string;
    accept?: string | null;
    config?: FlareBaseConfig;
    adminEnabled?: boolean;
  } = {},
): boolean {
  const method = (options.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  if (
    path === '/openapi.json'
    || RATE_LIMITED_CONTROL_PATHS.some((prefix) => isPathAtOrBelow(path, prefix))
  ) {
    return false;
  }

  // Built-in dashboard and integration-harness assets are served by ASSETS.
  if (path === '/harness' || path.startsWith('/harness/')) {
    return true;
  }
  if (
    options.adminEnabled !== false
    && (
      path === '/admin'
      || path.startsWith('/admin/')
      || path === '/favicon.ico'
      || path === '/favicon.svg'
      || path.startsWith('/_app/')
    )
  ) {
    return true;
  }

  const frontend = options.config?.frontend;
  if (!frontend) return false;

  const resolvedAssetPath = resolveFrontendAssetPath(path, {
    method,
    accept: options.accept,
    mountPath: frontend.mountPath,
    spaFallback: frontend.spaFallback,
  });
  if (resolvedAssetPath === null) return false;

  const mountPath = normalizeFrontendMountPath(frontend.mountPath);
  const isMountRoot = mountPath === '/'
    ? path === '/'
    : path === mountPath || path === `${mountPath}/`;
  const isExplicitAsset = (path.split('/').pop() ?? '').includes('.');
  const isHtmlNavigation = frontend.spaFallback === true
    && !!options.accept
    && (options.accept.includes('text/html') || options.accept.includes('application/xhtml+xml'));

  return isMountRoot || isExplicitAsset || isHtmlNavigation;
}

/** Determine the rate limit group for a request path */
export function getGroup(path: string): string {
  if (path.startsWith('/api/db/')) {
    // Database-live endpoints live under /api/db/ but are not database CRUD
    // operations. They still need a finite limit — `broadcast` in particular
    // fans out to every subscriber, so leaving it in the unlimited `global`
    // bucket is a DoS/amplification vector.
    if (path === '/api/db/subscribe' || path === '/api/db/connect-check' || path === '/api/db/broadcast') {
      return 'realtime';
    }
    return 'db';
  }
  if (path.startsWith('/api/storage/'))         return 'storage';
  if (path.startsWith('/api/functions/'))        return 'functions';
  if (path.startsWith('/api/analytics/track'))   return 'events';
  return 'global';
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function resolveRateLimitBypassScopes(path: string, method: string): ScopeString[] {
  const normalizedMethod = method.toUpperCase();
  const isRead = normalizedMethod === 'GET' || normalizedMethod === 'HEAD';
  const scopes: ScopeString[] = ['rate-limit:*:*:bypass'];

  if (isPathAtOrBelow(path, '/api/auth/admin')) {
    scopes.push('auth:admin:*:*');
    return scopes;
  }
  if (isPathAtOrBelow(path, '/api/auth')) {
    scopes.push('auth:*:*:bypass');
    return scopes;
  }
  if (path === '/api/db/broadcast' || path === '/api/db/subscribe' || path === '/api/db/connect-check') {
    scopes.push('db:channel:*:broadcast');
    return scopes;
  }
  if (path.startsWith('/api/db/')) {
    const segments = path.split('/').filter(Boolean);
    const tableRaw = segments[2] === 'tables'
      ? segments[3]
      : segments[3] === 'tables'
        ? segments[4]
        : undefined;
    if (tableRaw) {
      const table = safeDecodeSegment(tableRaw);
      const isReadSuffix =
        path.endsWith('/count')
        || path.endsWith('/search')
        || path.endsWith('/search-related');
      if (isRead || isReadSuffix) {
        scopes.push(`db:table:${table}:read`);
      }
      if (!isRead) {
        scopes.push(`db:table:${table}:write`);
      }
    }
    return scopes;
  }
  if (path.startsWith('/api/storage/')) {
    const segments = path.split('/').filter(Boolean);
    const bucketRaw = segments[2];
    if (bucketRaw) {
      const bucket = safeDecodeSegment(bucketRaw);
      if (normalizedMethod === 'DELETE' || path.endsWith('/delete-batch')) {
        scopes.push(`storage:bucket:${bucket}:delete`);
      } else if (isRead || path.endsWith('/signed-url') || path.endsWith('/signed-urls')) {
        scopes.push(`storage:bucket:${bucket}:read`);
      } else {
        scopes.push(`storage:bucket:${bucket}:write`);
      }
    }
    return scopes;
  }
  if (path.startsWith('/api/kv/')) {
    const segments = path.split('/').filter(Boolean);
    if (segments[2]) {
      const ns = safeDecodeSegment(segments[2]);
      scopes.push(`kv:namespace:${ns}:read`, `kv:namespace:${ns}:write`);
    }
    return scopes;
  }
  if (path.startsWith('/api/vectorize/')) {
    const segments = path.split('/').filter(Boolean);
    if (segments[2]) {
      const index = safeDecodeSegment(segments[2]);
      scopes.push(`vectorize:index:${index}:query`, `vectorize:index:${index}:write`);
    }
    return scopes;
  }
  if (isPathAtOrBelow(path, '/api/push/tokens')) {
    scopes.push(isRead ? 'push:token:*:read' : 'push:token:*:write');
    return scopes;
  }
  if (isPathAtOrBelow(path, '/api/push/logs')) {
    scopes.push('push:logs:*:read');
    return scopes;
  }
  if (isPathAtOrBelow(path, '/api/push')) {
    scopes.push('push:send:*:*');
    return scopes;
  }
  if (isPathAtOrBelow(path, '/api/analytics')) {
    scopes.push('analytics:*:*:*');
    return scopes;
  }
  if (isPathAtOrBelow(path, '/api/schema')) {
    scopes.push('schema:endpoint:*:read');
    return scopes;
  }
  if (path.startsWith('/api/functions/')) {
    const fnPath = path.slice('/api/functions/'.length);
    if (fnPath) {
      const matched = matchRoute(fnPath, normalizedMethod, { decodeParams: false });
      if (matched) {
        scopes.push(`functions:function:${matched.route.name}:execute`);
      }
      scopes.push(`functions:function:${fnPath}:execute`);
    }
    scopes.push('functions:*:*:*');
    return scopes;
  }
  if (isPathAtOrBelow(path, '/admin/api/data')) {
    scopes.push(resolveAdminDataScope(path, normalizedMethod));
    return scopes;
  }
  if (path === '/admin/api/internal/reset-password') {
    scopes.push('admin:admins:*:write');
    return scopes;
  }
  return scopes;
}

/**
 * Rate Limiting middleware — 2-layer architecture.
 *
 * 1. Software counter: config-driven (runtime config)
 * 2. Binding: ceiling safety net (wrangler.toml, 10M/60s)
 *
 * Auth routes are included in global group.
 * Valid Service Key requests authorized for the requested domain bypass app-level rate limits.
 * Identifier: stable signed user ID for standard authenticated APIs; trusted
 * client IP for anonymous, invalid, auth/control, and custom-bearer traffic.
 */
export const rateLimitMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const path = new URL(c.req.url).pathname;
  const config = c.env ? parseConfig(c.env) : undefined;
  if (isRateLimitExemptStaticRequest(path, {
    method: c.req.method,
    accept: c.req.header('accept'),
    config,
    adminEnabled: isAdminEnabled(c.env, config),
  })) {
    await next();
    return;
  }
  const group = getGroup(path);

  // ── Determine trusted network authority ──
  // Security: the CLI-managed runtime mode decides whether CF-Connecting-IP is
  // authoritative; X-Forwarded-For is never trusted.
  // Unknown/missing runtime modes collapse to one `unknown` bucket rather than
  // accepting a client-selected rate-limit key.
  const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';

  // ── Service Key check ──
  const explicitServiceKeyHeader = extractServiceKeyHeader(c.req) ?? undefined;
  const bearerToken = extractBearerToken(c.req) ?? undefined;
  const serviceKeyHeader = explicitServiceKeyHeader ?? bearerToken;
  let isServiceKey = false;
  if (serviceKeyHeader) {
    const constraintCtx: ConstraintContext = {
      env: c.env?.ENVIRONMENT,
      ip: ip !== 'unknown' ? ip : undefined,
    };
    const keymap = c.env ? buildKeymap(config ?? {}, c.env as never) : null;
    if (keymap !== null) {
      const candidateScopes = resolveRateLimitBypassScopes(path, c.req.method);
      isServiceKey = candidateScopes.some(
        (scope) => validateKey(serviceKeyHeader, scope, config ?? {}, c.env as never, keymap, constraintCtx).result === 'valid',
      );
    }
  }

  if (isServiceKey) {
    await next();
    return;
  }

  // Standard user access tokens use one stable signed subject across tabs,
  // sessions and network paths. Verify only the signature here, before any
  // session/authority read, then hand the payload to the admitted auth
  // middleware so the same request does not repeat the cryptographic check.
  // Auth endpoints and custom-bearer Functions retain their protocol-specific
  // anonymous/IP admission boundary.
  let identifier = ip;
  const isStandardUserApi = path.startsWith('/api/')
    && !isPathAtOrBelow(path, '/api/auth')
    && explicitServiceKeyHeader === undefined
    && bearerToken !== undefined
    && !usesCustomBearerAuth(path, c.req.method);
  if (isStandardUserApi && c.env.JWT_USER_SECRET) {
    try {
      const payload = await verifyAccessToken(bearerToken, c.env.JWT_USER_SECRET);
      if (typeof payload.sub === 'string' && payload.sub.length > 0) {
        identifier = `user:${payload.sub}`;
        c.set('rateLimitAccessToken', { token: bearerToken, payload });
      }
    } catch {
      // Invalid/expired tokens remain on the trusted IP bucket. The normal auth
      // middleware preserves the existing 401/anonymous behavior after rate
      // admission and does not trust this failed precheck.
    }
  }

  // ── Layer 1: Software counter (config-driven) ──
  const { requests, windowSec } = getLimit(config, group);
  const counterKey = `${group}:${identifier}`;

  if (!counter.check(counterKey, requests, windowSec)) {
    c.header('Retry-After', String(counter.getRetryAfter(counterKey)));
    return c.json(
      { code: 429, message: 'Too many requests. Please try again later.', group },
      429,
    );
  }

  // ── Layer 2: Binding ceiling ──
  const limiter = getRateLimitCeiling(c.env, group);
  if (limiter) {
    if ((await limiter.limit({ key: identifier })).success !== true) {
      c.header('Retry-After', '60');
      return c.json(
        { code: 429, message: 'Too many requests. Please try again later.', group },
        429,
      );
    }
  }

  // ── Also check global for non-global groups ──
  if (group !== 'global') {
    // Software counter for global
    const globalLimit = getLimit(config, 'global');
    const globalKey = `global:${identifier}`;
    if (!counter.check(globalKey, globalLimit.requests, globalLimit.windowSec)) {
      c.header('Retry-After', String(counter.getRetryAfter(globalKey)));
      return c.json(
        { code: 429, message: 'Too many requests. Please try again later.', group: 'global' },
        429,
      );
    }

    // Binding ceiling for global
    const globalLimiter = getRateLimitCeiling(c.env, 'global');
    if (globalLimiter) {
      if ((await globalLimiter.limit({ key: identifier })).success !== true) {
        c.header('Retry-After', '60');
        return c.json(
          { code: 429, message: 'Too many requests. Please try again later.', group: 'global' },
          429,
        );
      }
    }
  }

  await next();
};
