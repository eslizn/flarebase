/**
 * Auth routes — D1-first (Phase 3: Auth DO eliminated)
 *
 * All auth operations go directly to D1 via auth-d1-service.
 * Domain endpoints are registered in order from ./auth/*.ts.
 */
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import {
  validateKey,
  buildConstraintCtx,
  resolveServiceKeyCandidate,
} from '../lib/service-key.js';
import { counter, getLimit } from '../middleware/rate-limit.js';
import { parseConfig } from '../lib/runtime-config.js';
import { runtimeSettingsMiddleware } from '../lib/runtime-settings.js';
import { getRateLimitCeiling } from '../lib/worker-bindings.js';
import { handleRouteError } from '../lib/errors.js';
import { captchaMiddleware } from '../middleware/captcha-verify.js';
import { zodDefaultHook } from '../lib/schemas.js';
import {
  applyAuthNoStore,
  assertAuthTransportAllowed,
} from '../lib/auth-session-cookie.js';
import { createSessionAndTokens } from '../lib/auth-session-issuer.js';
import {
  dispatchAdminPasswordResetEmail,
  executeAuthHook,
  getAuthDb,
  getClientIP,
  getMfaConfig,
  issueMfaTicket,
} from './auth/shared.js';
import { registerAuthPasswordRoutes } from './auth/password.js';
import { registerAuthMagicLinkRoutes } from './auth/magic-link.js';
import { registerAuthPhoneOtpRoutes } from './auth/phone-otp.js';
import { registerAuthEmailOtpRoutes } from './auth/email-otp.js';
import { registerAuthMfaRoutes } from './auth/mfa.js';
import { registerAuthSessionsAccountRoutes } from './auth/sessions-account.js';
import { registerAuthPasskeysRoutes } from './auth/passkeys.js';
import { registerAuthProfileIdentitiesRoutes } from './auth/profile-identities.js';
import { registerAuthVerificationWechatRoutes } from './auth/verification-wechat.js';

export {
  createSessionAndTokens,
  dispatchAdminPasswordResetEmail,
  executeAuthHook,
  getMfaConfig,
  issueMfaTicket,
};

export const authRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

// Ensure errors propagate to parent app's error handler
authRoute.onError((err, c) => handleRouteError(err, c, {
  beforeResponse: applyAuthNoStore,
  logLabel: 'Auth unhandled error:',
}));

// ─── D1 Schema Middleware ───

authRoute.use('*', runtimeSettingsMiddleware);

authRoute.use('*', async (c, next) => {
  assertAuthTransportAllowed(c);
  applyAuthNoStore(c);
  await next();
});

authRoute.use('*', async (c, next) => {
  await getAuthDb(c).ensureAuthSchema();
  await next();
});

// ─── Auth Rate Limiting Middleware ───
// 2-layer: software counter (config-driven) + Binding ceiling
// Service Key는 auth 그룹 바이패스

authRoute.use('*', async (c, next) => {
  // Service Key bypasses auth rate limit
  const providedServiceKey = resolveServiceKeyCandidate(
    c.req,
    c.get('serviceKeyToken') as string | null | undefined,
  );
  if (providedServiceKey) {
    const config = c.env ? parseConfig(c.env) : {};
    const { result: skResult } = validateKey(
      providedServiceKey,
      'auth:*:*:bypass',
      config,
      c.env as never,
      undefined,
      buildConstraintCtx((c.env ?? {}) as { ENVIRONMENT?: string }, c.req),
    );
    if (skResult === 'valid') {
      c.set('authRateLimitBypass', true);
      await next();
      return;
    }
    // 'invalid' key provided — still fall through to normal rate limiting
    // (don't throw here; auth routes return their own errors)
  }

  const ip = getClientIP(c.env, c.req.raw);
  const config = c.env ? parseConfig(c.env) : undefined;

  // Layer 1: Software counter (config-driven)
  const { requests, windowSec } = getLimit(config, 'auth');
  const counterKey = `auth:${ip}`;
  if (!counter.check(counterKey, requests, windowSec)) {
    throw new FlareBaseError(429, 'Too many requests. Try again later.', undefined, 'rate-limited');
  }

  // Layer 2: Binding ceiling
  const authLimiter = getRateLimitCeiling(c.env, 'auth');
  if (authLimiter) {
    if ((await authLimiter.limit({ key: ip })).success !== true) {
      throw new FlareBaseError(429, 'Too many requests. Try again later.', undefined, 'rate-limited');
    }
  }
  await next();
});

// ─── Captcha Middleware ───
// Applied per-route after rate limiting. Service Key requests bypass.
authRoute.use('/signup', captchaMiddleware('signup'));
authRoute.use('/signin', captchaMiddleware('signin'));
authRoute.use('/signin/anonymous', captchaMiddleware('anonymous'));
authRoute.use('/signin/magic-link', captchaMiddleware('magic-link'));
authRoute.use('/signin/email-otp', captchaMiddleware('email-otp'));
authRoute.use('/signin/phone', captchaMiddleware('phone'));
authRoute.use('/request-password-reset', captchaMiddleware('password-reset'));
authRoute.use('/wechat-miniprogram', captchaMiddleware('signin'));

registerAuthPasswordRoutes(authRoute);
registerAuthMagicLinkRoutes(authRoute);
registerAuthPhoneOtpRoutes(authRoute);
registerAuthEmailOtpRoutes(authRoute);
registerAuthMfaRoutes(authRoute);
registerAuthSessionsAccountRoutes(authRoute);
registerAuthPasskeysRoutes(authRoute);
registerAuthProfileIdentitiesRoutes(authRoute);
registerAuthVerificationWechatRoutes(authRoute);
