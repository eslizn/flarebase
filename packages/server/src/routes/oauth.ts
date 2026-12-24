/**
 * OAuth routes — Worker-level OAuth2 flow
 *
 * Mounted at /api/auth/oauth — domain handlers live under ./oauth/*.ts.
 */
import { getRateLimitCeiling } from '../lib/worker-bindings.js';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { parseConfig } from '../lib/runtime-config.js';
import { runtimeSettingsMiddleware } from '../lib/runtime-settings.js';
import { zodDefaultHook } from '../lib/schemas.js';
import { resolveServiceKeyCandidate, validateKey, buildConstraintCtx } from '../lib/service-key.js';
import { captchaMiddleware } from '../middleware/captcha-verify.js';
import { counter, getLimit } from '../middleware/rate-limit.js';
import { applyAuthNoStore, assertAuthTransportAllowed } from '../lib/auth-session-cookie.js';
import { handleRouteError } from '../lib/errors.js';
import {
  getAuthDb,
  getClientIP,
  normalizeOAuthTokens,
  normalizeOAuthUserInfo,
  parseAppleFormDisplayName,
  resolveOAuthBaseUrl,
} from './oauth/shared.js';
import { registerOAuthSignInRoutes } from './oauth/signin-routes.js';
import { registerOAuthLinkRoutes } from './oauth/link-routes.js';

export {
  normalizeOAuthTokens,
  normalizeOAuthUserInfo,
  parseAppleFormDisplayName,
  resolveOAuthBaseUrl,
};

export const oauthRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });
oauthRoute.use('*', runtimeSettingsMiddleware);

// Error handler for OAuth sub-app
oauthRoute.onError((err, c) => handleRouteError(err, c, {
  beforeResponse: applyAuthNoStore,
  logLabel: 'OAuth unhandled error:',
  fallbackMessage: 'OAuth flow failed unexpectedly. Check the worker logs for the original exception.',
}));

// ─── D1 Schema Middleware ───

oauthRoute.use('*', async (c, next) => {
  assertAuthTransportAllowed(c);
  applyAuthNoStore(c);
  await next();
});

// OAuth is mounted as a separate sub-app, so it must enforce the auth budget
// itself rather than falling through to the permissive global release default.
oauthRoute.use('*', async (c, next) => {
  const providedServiceKey = resolveServiceKeyCandidate(
    c.req,
    c.get('serviceKeyToken') as string | null | undefined,
  );
  if (providedServiceKey) {
    try {
      const { result } = validateKey(
        providedServiceKey,
        'auth:*:*:bypass',
        parseConfig(c.env),
        c.env as never,
        undefined,
        buildConstraintCtx((c.env ?? {}) as { ENVIRONMENT?: string }, c.req),
      );
      if (result === 'valid') {
        await next();
        return;
      }
    } catch {
      // Invalid/malformed keys receive the ordinary per-IP budget.
    }
  }

  const ip = getClientIP(c.env, c.req.raw);
  const config = parseConfig(c.env);
  const { requests, windowSec } = getLimit(config, 'auth');
  const counterKey = `auth:${ip}`;
  if (!counter.check(counterKey, requests, windowSec)) {
    c.header('Retry-After', String(counter.getRetryAfter(counterKey)));
    throw new FlareBaseError(429, 'Too many requests. Try again later.', undefined, 'rate-limited');
  }
  const limiter = getRateLimitCeiling(c.env, 'auth');
  if (limiter) {
    if ((await limiter.limit({ key: ip })).success !== true) {
      c.header('Retry-After', '60');
      throw new FlareBaseError(429, 'Too many requests. Try again later.', undefined, 'rate-limited');
    }
  }
  await next();
});

oauthRoute.use('*', async (c, next) => {
  await getAuthDb(c).ensureAuthSchema();
  await next();
});

// ─── Captcha for OAuth start ───
// captcha_token is passed as query parameter for GET requests
oauthRoute.use('/:provider', async (c, next) => {
  if (c.req.method !== 'GET') {
    await next();
    return;
  }
  return captchaMiddleware('oauth')(c, next);
});

registerOAuthSignInRoutes(oauthRoute);
registerOAuthLinkRoutes(oauthRoute);
