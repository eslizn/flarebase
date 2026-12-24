import { getOAuthStateCoordinator, requireRequestBackground } from '../../lib/worker-bindings.js';
import { z, type HonoEnv } from '../../lib/hono.js';
import type { Context, MiddlewareHandler } from 'hono';
import type { Env } from '../../types.js';
import { FlareBaseError } from '@flarebase/shared';
import { parseConfig } from '../../lib/runtime-config.js';
import { type OAuthUserInfo, type OAuthTokens, type SupportedProvider } from '../../lib/oauth-providers.js';
import * as authView from '../../lib/auth-view.js';
import { resolveAuthDb, type AuthDb } from '../../lib/auth-db.js';
import { getTrustedClientIp } from '../../lib/client-ip.js';
import { resolvePublicRequestOrigin } from '../../lib/public-origin.js';
import { getWorkerUrl } from '../../lib/functions.js';
import { isCookieAuthTransport, setOAuthBrowserGeneration, setRefreshCookie } from '../../lib/auth-session-cookie.js';
import { createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { executeAuthHook } from '../auth/shared.js';

/** Resolve AuthDb from Hono context. Defaults to D1 (DB binding). */
export function getAuthDb(c: { env: unknown }): AuthDb {
  return resolveAuthDb(c.env as Record<string, unknown>);
}

/** Resolve AuthDb from env directly (for helper functions). */
export function getAuthDbFromEnv(env: unknown): AuthDb {
  return resolveAuthDb(env as Record<string, unknown>);
}

export type OAuthRuntimeConfig = Record<string, unknown> & {
  baseUrl?: string;
  captcha?: boolean;
  release?: boolean;
  auth?: {
    session?: {
      accessTokenTTL?: string;
      refreshTokenTTL?: string;
    };
  };
};

export function getOAuthRuntimeConfig(env: Env): OAuthRuntimeConfig {
  return parseConfig(env) as unknown as OAuthRuntimeConfig;
}

// ─── Helpers ───

export function resolveOAuthBaseUrl(env: Env, request: Request): string {
  const config = getOAuthRuntimeConfig(env);
  const configured = typeof config.baseUrl === 'string' && config.baseUrl.trim()
    ? config.baseUrl.trim()
    : null;
  const raw = configured ?? resolvePublicRequestOrigin(request);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FlareBaseError(500, 'OAuth baseUrl must be an absolute HTTP(S) origin.', undefined, 'invalid-config');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.username
    || url.password
    || (url.pathname !== '' && url.pathname !== '/')
    || url.search
    || url.hash
  ) {
    throw new FlareBaseError(500, 'OAuth baseUrl must contain only an HTTP(S) origin.', undefined, 'invalid-config');
  }
  const requestUrl = new URL(request.url);
  const localDevelopmentLoopback = env.FLAREBASE_RUNTIME_MODE === 'local-development'
    && (() => {
      const ip = getTrustedClientIp(env, request);
      return ip === '::1' || ip === '[::1]' || ip?.startsWith('127.') === true;
    })()
    && requestUrl.protocol === 'http:'
    && (requestUrl.hostname === 'localhost'
      || requestUrl.hostname === '127.0.0.1'
      || requestUrl.hostname === '[::1]')
    && url.protocol === 'http:'
    && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]');
  if (config.release === true && url.protocol !== 'https:' && !localDevelopmentLoopback) {
    throw new FlareBaseError(500, 'OAuth baseUrl must use HTTPS in release mode.', undefined, 'invalid-config');
  }
  return url.origin;
}

export function getBaseUrl(c: { env: Env; req: { raw: Request } }): string {
  return resolveOAuthBaseUrl(c.env, c.req.raw);
}

export function generateState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const OAUTH_RECOVERY_NONCE_PATTERN = /^[0-9a-f]{64}$/;
export const OAUTH_CALLBACK_CODE_MAX = 8192;
export const OAUTH_CALLBACK_ERROR_MAX = 256;
export const OAUTH_CALLBACK_ERROR_DESCRIPTION_MAX = 2048;
export const OAUTH_COMPLETION_TTL_SECONDS = 5 * 60;
export const oauthStateSchema = z.string().regex(OAUTH_RECOVERY_NONCE_PATTERN);
export const oauthCallbackQuerySchema = z.object({
  code: z.string().max(OAUTH_CALLBACK_CODE_MAX).optional(),
  state: oauthStateSchema.optional(),
  error: z.string().max(OAUTH_CALLBACK_ERROR_MAX).optional(),
  error_description: z.string().max(OAUTH_CALLBACK_ERROR_DESCRIPTION_MAX).optional(),
});
export const oauthRecoveryNonceSchema = z.string()
  .regex(OAUTH_RECOVERY_NONCE_PATTERN)
  .openapi({
    description: 'Optional 32-byte lowercase hexadecimal client SDK callback-binding nonce.',
    example: 'ab'.repeat(32),
  });
export const oauthRedirectQuerySchema = z.object({
  captcha_token: z.string().optional().openapi({ description: 'Optional CAPTCHA token for OAuth start.' }),
  auth_transport: z.string().optional().openapi({ description: "Optional refresh-token transport; only 'cookie' is supported." }),
  redirect_url: z.string().optional().openapi({ description: 'Client application callback URL.' }),
  redirectUrl: z.string().optional().openapi({ description: 'Legacy camelCase alias for redirect_url.' }),
  oauth_recovery_nonce: oauthRecoveryNonceSchema.optional(),
});
export const oauthLinkStartBodySchema = z.object({
  redirectUrl: z.string().optional().openapi({ description: 'Client application callback URL.' }),
  state: z.string().max(1024).optional().openapi({ description: 'Optional application state returned with the callback.' }),
  oauthRecoveryNonce: oauthRecoveryNonceSchema.optional(),
});
export const oauthCallbackFormSchema = z.object({
  code: z.string().max(OAUTH_CALLBACK_CODE_MAX).optional(),
  state: oauthStateSchema.optional(),
  error: z.string().max(OAUTH_CALLBACK_ERROR_MAX).optional(),
  error_description: z.string().max(OAUTH_CALLBACK_ERROR_DESCRIPTION_MAX).optional(),
  user: z.string().max(8192).optional().openapi({
    description: 'Apple first-authorization user profile JSON.',
  }),
});

export interface OAuthCallbackInput {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
  appleUser?: string;
}

export function validateOAuthCallbackInput(input: OAuthCallbackInput): void {
  if (input.state !== undefined && !OAUTH_RECOVERY_NONCE_PATTERN.test(input.state)) {
    throw new FlareBaseError(400, 'Invalid OAuth state.', undefined, 'validation-failed');
  }
  if (input.code !== undefined && input.code.length > OAUTH_CALLBACK_CODE_MAX) {
    throw new FlareBaseError(400, 'OAuth code is too large.', undefined, 'validation-failed');
  }
  if (input.error !== undefined && input.error.length > OAUTH_CALLBACK_ERROR_MAX) {
    throw new FlareBaseError(400, 'OAuth error is too large.', undefined, 'validation-failed');
  }
  if (
    input.errorDescription !== undefined
    && input.errorDescription.length > OAUTH_CALLBACK_ERROR_DESCRIPTION_MAX
  ) {
    throw new FlareBaseError(400, 'OAuth error description is too large.', undefined, 'validation-failed');
  }
  if (input.appleUser !== undefined && input.appleUser.length > 8192) {
    throw new FlareBaseError(400, 'Apple user payload is too large.', undefined, 'validation-failed');
  }
}

export function oauthStateKey(provider: string, state: string): string {
  return `oauth:state:${provider}:${state}`;
}

export function oauthLinkStateKey(provider: string, state: string): string {
  return `oauth:link-state:${provider}:${state}`;
}

export function normalizeOAuthUserInfo(userInfo: OAuthUserInfo): OAuthUserInfo {
  const providerUserId = typeof userInfo.providerUserId === 'string'
    ? userInfo.providerUserId.trim()
    : '';
  if (
    !providerUserId
    || providerUserId.length > 512
    || providerUserId === 'undefined'
    || providerUserId === 'null'
  ) {
    throw new FlareBaseError(400, 'OAuth provider returned an invalid user identifier.', undefined, 'invalid-provider-response');
  }
  let email: string | null = null;
  if (userInfo.email !== null) {
    if (typeof userInfo.email !== 'string') {
      throw new FlareBaseError(400, 'OAuth provider returned an invalid email.', undefined, 'invalid-provider-response');
    }
    email = userInfo.email.trim().toLowerCase();
    if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new FlareBaseError(400, 'OAuth provider returned an invalid email.', undefined, 'invalid-provider-response');
    }
  }
  const displayName = userInfo.displayName === null ? null : userInfo.displayName?.trim();
  if (displayName !== null && (typeof displayName !== 'string' || displayName.length > 200)) {
    throw new FlareBaseError(400, 'OAuth provider returned an invalid display name.', undefined, 'invalid-provider-response');
  }
  let avatarUrl = userInfo.avatarUrl;
  if (avatarUrl !== null) {
    if (typeof avatarUrl !== 'string' || avatarUrl.length > 2048) {
      throw new FlareBaseError(400, 'OAuth provider returned an invalid avatar URL.', undefined, 'invalid-provider-response');
    }
    try {
      const avatar = new URL(avatarUrl);
      if (avatar.protocol !== 'https:' && avatar.protocol !== 'http:') throw new Error('scheme');
      avatarUrl = avatar.toString();
    } catch {
      throw new FlareBaseError(400, 'OAuth provider returned an invalid avatar URL.', undefined, 'invalid-provider-response');
    }
  }
  return { ...userInfo, providerUserId, email, displayName: displayName || null, avatarUrl };
}

export function normalizeOAuthTokens(
  tokens: OAuthTokens,
  providerName: SupportedProvider,
): OAuthTokens {
  if (
    typeof tokens.accessToken !== 'string'
    || !tokens.accessToken
    || tokens.accessToken.length > 16_384
  ) {
    throw new FlareBaseError(400, 'OAuth provider returned an invalid access token.', undefined, 'invalid-provider-response');
  }
  if (tokens.idToken !== undefined && (typeof tokens.idToken !== 'string' || !tokens.idToken || tokens.idToken.length > 32_768)) {
    throw new FlareBaseError(400, 'OAuth provider returned an invalid ID token.', undefined, 'invalid-provider-response');
  }
  if ((providerName === 'apple' || providerName.startsWith('oidc:')) && !tokens.idToken) {
    throw new FlareBaseError(400, 'OAuth provider response is missing id_token.', undefined, 'invalid-provider-response');
  }
  if (typeof tokens.tokenType !== 'string' || !tokens.tokenType || tokens.tokenType.length > 64) {
    throw new FlareBaseError(400, 'OAuth provider returned an invalid token type.', undefined, 'invalid-provider-response');
  }
  if (tokens.refreshToken !== undefined && (typeof tokens.refreshToken !== 'string' || tokens.refreshToken.length > 16_384)) {
    throw new FlareBaseError(400, 'OAuth provider returned an invalid refresh token.', undefined, 'invalid-provider-response');
  }
  return tokens;
}

export function ticketUserInfo(userInfo: OAuthUserInfo): OAuthUserInfo {
  return { ...userInfo, raw: {} };
}

export const oauthCompletionBodySchema = z.object({
  ticket: oauthStateSchema,
  oauthRecoveryNonce: oauthRecoveryNonceSchema.optional(),
});

export interface OAuthSignInCompletion {
  kind: 'signin';
  provider: SupportedProvider;
  userInfo: OAuthUserInfo;
  oauthRecoveryNonce: string | null;
  authTransport: 'body' | 'cookie';
  browserGeneration?: string;
  newUserId?: string;
  lifecycleBefore?: 'signUp' | 'signIn';
  oauthReservationId?: string;
  emailReservationId?: string;
}

export interface OAuthLinkCompletion {
  kind: 'link';
  provider: SupportedProvider;
  userInfo: OAuthUserInfo;
  linkUserId: string;
  linkSessionId: string;
  linkMode: 'anonymous-upgrade' | 'attach-oauth';
  oauthRecoveryNonce: string | null;
  authTransport: 'body' | 'cookie';
  browserGeneration?: string;
  identityMutationStarted?: boolean;
}

export function assertCompletionBinding(
  c: Context<HonoEnv>,
  stored: { oauthRecoveryNonce: string | null; authTransport: 'body' | 'cookie' },
  suppliedNonce: string | undefined,
): void {
  if ((stored.oauthRecoveryNonce ?? undefined) !== suppliedNonce) {
    throw new FlareBaseError(400, 'OAuth completion nonce mismatch.', undefined, 'invalid-token');
  }
  const requestedTransport = isCookieAuthTransport(c) ? 'cookie' : 'body';
  if (stored.authTransport !== requestedTransport) {
    throw new FlareBaseError(400, 'OAuth completion transport mismatch.', undefined, 'invalid-token');
  }
}

export type OAuthLifecycleEvent = 'signUp' | 'signIn';

export interface OAuthLifecycleHooks {
  readonly oauthReservationId?: string;
  readonly emailReservationId?: string;
  checkpointOAuthReservation(reservationId: string): Promise<void>;
  checkpointEmailReservation(reservationId: string): Promise<void>;
  beforeSignUp(userId: string, provider: SupportedProvider, userInfo: OAuthUserInfo): Promise<void>;
  beforeSignIn(user: Record<string, unknown>): Promise<void>;
  assertFinalizeOutcome(created: boolean): void;
}

export function createOAuthLifecycleHooks(
  c: Context<HonoEnv>,
  completion?: OAuthSignInCompletion,
  checkpoint?: () => Promise<void>,
  directProvider?: SupportedProvider,
): OAuthLifecycleHooks {
  let beforeEvent: OAuthLifecycleEvent | undefined = completion?.lifecycleBefore;
  const authProvider = completion?.provider ?? directProvider;
  const run = async (event: OAuthLifecycleEvent, userData: Record<string, unknown>) => {
    if (completion?.lifecycleBefore) {
      if (completion.lifecycleBefore !== event) {
        throw new FlareBaseError(
          409,
          'OAuth account state changed during lifecycle validation.',
          undefined,
          'auth-state-changed',
        );
      }
      beforeEvent = completion.lifecycleBefore;
      return;
    }
    await executeAuthHook(
      c.env,
      requireRequestBackground(c),
      event === 'signUp' ? 'beforeSignUp' : 'beforeSignIn',
      userData,
      {
        blocking: true,
        workerUrl: getWorkerUrl(c.req.url, c.env),
        authMethod: 'oauth',
        ...(authProvider ? { authProvider } : {}),
      },
    );
    if (completion) {
      completion.lifecycleBefore = event;
      await checkpoint?.();
    }
    beforeEvent = event;
  };
  return {
    get oauthReservationId() {
      return completion?.oauthReservationId;
    },
    get emailReservationId() {
      return completion?.emailReservationId;
    },
    checkpointOAuthReservation: async (reservationId) => {
      if (!completion || completion.oauthReservationId === reservationId) return;
      completion.oauthReservationId = reservationId;
      await checkpoint?.();
    },
    checkpointEmailReservation: async (reservationId) => {
      if (!completion || completion.emailReservationId === reservationId) return;
      completion.emailReservationId = reservationId;
      await checkpoint?.();
    },
    beforeSignUp: (userId, provider, userInfo) => run('signUp', {
      id: userId,
      email: userInfo.email,
      displayName: userInfo.displayName,
      avatarUrl: userInfo.avatarUrl,
      provider,
    }),
    beforeSignIn: (user) => run('signIn', authView.sanitizeUser(user)),
    assertFinalizeOutcome: (created) => {
      const committedEvent: OAuthLifecycleEvent = created ? 'signUp' : 'signIn';
      if (beforeEvent !== committedEvent) {
        throw new FlareBaseError(
          409,
          'OAuth lifecycle classification changed during atomic finalization.',
          undefined,
          'auth-state-changed',
        );
      }
    },
  };
}

export function scheduleOAuthAfterLifecycleHook(
  c: Context<HonoEnv>,
  event: OAuthLifecycleEvent,
  user: Record<string, unknown>,
  authProvider: SupportedProvider,
): void {
  const trigger = event === 'signUp' ? 'afterSignUp' : 'afterSignIn';
  requireRequestBackground(c).waitUntil(
    executeAuthHook(
      c.env,
      requireRequestBackground(c),
      trigger,
      user,
      {
        workerUrl: getWorkerUrl(c.req.url, c.env),
        authMethod: 'oauth',
        authProvider,
      },
    ).catch(() => undefined),
  );
}

export async function completionStorageKey(prefix: string, components: Array<string | null | undefined>): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(components.map((value) => value ?? null)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  const suffix = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}:${suffix}`;
}

export interface OAuthResult {
  user: Record<string, unknown>;
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  created: boolean;
}

export interface OAuthMfaRequiredResult {
  mfaRequired: true;
  mfaTicket: string;
  factors: Array<{ id: unknown; type: unknown }>;
  created?: false;
}

export type OAuthCallbackResult = OAuthResult | OAuthMfaRequiredResult;

export function isOAuthMfaRequired(result: OAuthCallbackResult): result is OAuthMfaRequiredResult {
  return 'mfaRequired' in result && result.mfaRequired === true;
}

export interface CachedOAuthCompletionResult {
  version: 1;
  kind: 'signin' | 'link';
  result: OAuthCallbackResult;
  status: 200 | 201;
  acceptedBrowserGenerations?: string[];
  acceptedLinkSessionIds?: string[];
}

export function completionSessionId(storageKey: string): string {
  const digest = storageKey.slice(storageKey.lastIndexOf(':') + 1);
  return `oauth_${digest}`;
}

export async function claimCompletionWithWait(env: Env, storageKey: string) {
  const claimId = generateState();
  const deadline = Date.now() + 10_000;
  while (true) {
    const claim = await getOAuthStateCoordinator(env).claim(storageKey, claimId);
    if (claim.status !== 'in-progress') return claim;
    if (Date.now() >= deadline) {
      throw new FlareBaseError(
        503,
        'OAuth completion is still in progress. Retry the same ticket.',
        undefined,
        'temporarily-unavailable',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export function startCompletionLeaseHeartbeat(env: Env, storageKey: string, claimId: string) {
  let stopped = false;
  let lost = false;
  let pending: Promise<void> = Promise.resolve();
  const renew = () => {
    pending = pending.then(async () => {
      if (stopped || lost) return;
      try {
        if (!await getOAuthStateCoordinator(env).renew(storageKey, claimId)) lost = true;
      } catch {
        // A transient coordinator failure is retried on the next heartbeat;
        // exact ownership is checked synchronously again before completion.
      }
    });
    return pending;
  };
  const timer = setInterval(() => { void renew(); }, 5_000);
  return {
    async assertAndRenew(): Promise<void> {
      await renew();
      if (lost) {
        throw new FlareBaseError(
          503,
          'OAuth completion ownership changed. Retry the same ticket.',
          undefined,
          'temporarily-unavailable',
        );
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      await pending;
    },
  };
}

export function parseCachedCompletion(raw: string, expectedKind: 'signin' | 'link'): CachedOAuthCompletionResult {
  let cached: CachedOAuthCompletionResult;
  try {
    cached = JSON.parse(raw) as CachedOAuthCompletionResult;
  } catch {
    throw new FlareBaseError(500, 'Invalid cached OAuth completion result.', undefined, 'internal-error');
  }
  if (
    cached.version !== 1
    || cached.kind !== expectedKind
    || (cached.status !== 200 && cached.status !== 201)
    || !cached.result
  ) {
    throw new FlareBaseError(500, 'Invalid cached OAuth completion result.', undefined, 'internal-error');
  }
  if (isOAuthMfaRequired(cached.result)) {
    if (
      expectedKind !== 'signin'
      || cached.status !== 200
      || typeof cached.result.mfaTicket !== 'string'
      || !Array.isArray(cached.result.factors)
    ) {
      throw new FlareBaseError(500, 'Invalid cached OAuth completion result.', undefined, 'internal-error');
    }
    return cached;
  }
  if (
    typeof cached.result.accessToken !== 'string'
    || typeof cached.result.refreshToken !== 'string'
  ) {
    throw new FlareBaseError(500, 'Invalid cached OAuth completion result.', undefined, 'internal-error');
  }
  return cached;
}

export function assertCachedBrowserGeneration(
  cached: CachedOAuthCompletionResult,
  requestedTransport: 'body' | 'cookie',
  currentBrowserGeneration: string | null,
): void {
  if (requestedTransport !== 'cookie') return;
  if (
    !currentBrowserGeneration
    || !cached.acceptedBrowserGenerations?.includes(currentBrowserGeneration)
  ) {
    throw new FlareBaseError(409, 'The browser session changed during OAuth completion.', undefined, 'auth-state-changed');
  }
}

export function oauthCompletionResponse(
  c: Context<HonoEnv>,
  cached: CachedOAuthCompletionResult,
): Response {
  if (isOAuthMfaRequired(cached.result)) {
    const { created: _created, ...challengePayload } = cached.result;
    return c.json(challengePayload, 200);
  }
  if (cached.acceptedBrowserGenerations) {
    const finalGeneration = cached.acceptedBrowserGenerations.at(-1);
    if (!finalGeneration) {
      throw new FlareBaseError(500, 'Invalid OAuth browser generation.', undefined, 'internal-error');
    }
    setOAuthBrowserGeneration(c, finalGeneration);
    setRefreshCookie(c, cached.result.refreshToken);
    const { refreshToken: _refreshToken, ...safeResult } = cached.result;
    return c.json({ ...safeResult, sessionTransport: 'cookie' }, cached.status);
  }
  return c.json(cached.result, cached.status);
}

export function parseAppleFormDisplayName(raw: string | undefined): string | null {
  if (!raw) return null;
  if (raw.length > 8192) {
    throw new FlareBaseError(400, 'Apple user payload is too large.', undefined, 'validation-failed');
  }
  try {
    const parsed = JSON.parse(raw) as {
      name?: { firstName?: unknown; lastName?: unknown };
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    const firstName = parsed.name?.firstName;
    const lastName = parsed.name?.lastName;
    if (firstName !== undefined && typeof firstName !== 'string') throw new Error('invalid');
    if (lastName !== undefined && typeof lastName !== 'string') throw new Error('invalid');
    const displayName = [firstName, lastName]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .map((part) => part.trim())
      .join(' ');
    if (displayName.length > 200) throw new Error('invalid');
    return displayName || null;
  } catch {
    throw new FlareBaseError(400, 'Invalid Apple user payload.', undefined, 'validation-failed');
  }
}

/**
 * @hono/zod-openapi only treats an optional JSON body as absent when the
 * Content-Type header is also absent. Some older SDK transports send that
 * header with no body, so normalize that equivalent empty request before the
 * generated validator runs. Non-empty JSON still goes through Zod unchanged.
 */
export const normalizeOptionalEmptyJsonBody: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const contentType = c.req.header('content-type');
  if (
    contentType
    && /^application\/(?:[a-z.-]+\+)?json(?:\s*;.*)?$/i.test(contentType)
  ) {
    const rawText = c.req.raw.body === null ? '' : await c.req.raw.clone().text();
    if (rawText.trim() === '' || rawText.trim() === 'null') {
      const headers = new Headers(c.req.raw.headers);
      headers.delete('content-type');
      c.req.raw = new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers,
      });
    }
  }
  await next();
};

export function parseOAuthRecoveryNonce(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !OAUTH_RECOVERY_NONCE_PATTERN.test(value)) {
    throw new FlareBaseError(
      400,
      'Invalid OAuth recovery nonce.',
      undefined,
      'validation-failed',
    );
  }
  return value;
}

export function getClientIP(env: Env, request: Request): string {
  return getTrustedClientIp(env, request) ?? 'unknown';
}

/**
 * Create a session and generate JWT tokens for an OAuth user.
 * Shared by all OAuth flows (sign-in, auto-link, create, link).
 */
export async function createOAuthSessionAndTokens(
  env: Env,
  user: Record<string, unknown>,
  request: Request,
  completionSessionId?: string,
): Promise<{ accessToken: string; refreshToken: string; sessionId: string }> {
  const userId = user.id as string;
  const userAgent = (request.headers.get('user-agent') ?? 'unknown').slice(0, 512);
  return createSessionAndTokens(
    env,
    userId,
    getTrustedClientIp(env, request) ?? 'unknown',
    userAgent,
    completionSessionId
      ? { sessionId: completionSessionId, reuseExisting: true }
      : undefined,
  );
}
