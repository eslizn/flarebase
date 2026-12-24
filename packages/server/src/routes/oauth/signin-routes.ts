import { getOAuthStateCoordinator } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Context } from 'hono';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { appendRedirectParams, parseClientRedirectUrl } from '../../lib/auth-redirect.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { resolveServiceKeyCandidate, validateKey, buildConstraintCtx } from '../../lib/service-key.js';
import {
  isSupportedProvider,
  createOAuthProvider,
  getOAuthProviderConfig,
  getAllowedOAuthProviders,
  generatePKCE,
  verifyAppleIdToken,
  verifyOIDCIdToken,
  assertOIDCUserInfoSubject,
  validateOIDCProviderSecurity,
  prefetchOIDCDiscovery,
  type OAuthUserInfo,
  type OIDCProviderConfig,
} from '../../lib/oauth-providers.js';
import { generateId } from '../../lib/uuid.js';
import {
  assertCookieAuthEnabled,
  cookieSessionResponse,
  ensureOAuthBrowserGeneration,
  isCookieAuthTransport,
  readOAuthBrowserGeneration,
  setOAuthStateCookie,
  clearOAuthStateCookie,
  verifyOAuthStateCookie,
  verifyOAuthBrowserGeneration,
} from '../../lib/auth-session-cookie.js';
import {
  CachedOAuthCompletionResult,
  OAUTH_COMPLETION_TTL_SECONDS,
  OAuthCallbackInput,
  OAuthSignInCompletion,
  assertCachedBrowserGeneration,
  assertCompletionBinding,
  claimCompletionWithWait,
  completionSessionId,
  completionStorageKey,
  createOAuthLifecycleHooks,
  generateState,
  getBaseUrl,
  getOAuthRuntimeConfig,
  normalizeOAuthTokens,
  normalizeOAuthUserInfo,
  oauthCallbackFormSchema,
  oauthCallbackQuerySchema,
  oauthCompletionBodySchema,
  oauthCompletionResponse,
  oauthRedirectQuerySchema,
  oauthStateKey,
  parseAppleFormDisplayName,
  parseCachedCompletion,
  parseOAuthRecoveryNonce,
  scheduleOAuthAfterLifecycleHook,
  startCompletionLeaseHeartbeat,
  ticketUserInfo,
  validateOAuthCallbackInput,
} from './shared.js';
import { isOAuthMfaRequired, processOAuthCallback } from './callback-core.js';

export function registerOAuthSignInRoutes(oauthRoute: RelaxedInstance<HonoEnv>): void {
  // ─── GET /api/auth/oauth/:provider — Redirect to OAuth provider ───

  const oauthRedirect = createRoute({
    operationId: 'oauthRedirect',
    method: 'get',
    path: '/{provider}',
    tags: ['client'],
    summary: 'Start OAuth redirect',
    request: {
      params: z.object({ provider: z.string() }),
      query: oauthRedirectQuerySchema,
    },
    responses: {
      302: { description: 'Redirect to OAuth provider' },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  oauthRoute.openapi(oauthRedirect, async (c) => {
    c.header('Referrer-Policy', 'no-referrer');
    const providerName = c.req.param('provider')!;
    const query = c.req.valid('query') as z.infer<typeof oauthRedirectQuerySchema>;
    const authTransport = query.auth_transport?.trim().toLowerCase();
    if (authTransport && authTransport !== 'cookie') {
      throw new FlareBaseError(400, `Unsupported auth transport '${authTransport}'.`, undefined, 'invalid-input');
    }
    const cookieTransport = authTransport === 'cookie';
    if (cookieTransport) assertCookieAuthEnabled(c);
    const appRedirectUrl = parseClientRedirectUrl(
      c.env,
      query.redirect_url ?? query.redirectUrl,
      c.req.raw,
    );
    const oauthRecoveryNonce = parseOAuthRecoveryNonce(
      query.oauth_recovery_nonce,
    );

    if (!isSupportedProvider(providerName)) {
      throw new FlareBaseError(400, `Unsupported OAuth provider: ${providerName}`, undefined, 'validation-failed');
    }
    await ensureAuthActionAllowed(c, 'oauthRedirect', { provider: providerName });

    // Check if provider is allowed
    const configObj = getOAuthRuntimeConfig(c.env);
    const allowed = getAllowedOAuthProviders(configObj);
    if (allowed.length > 0 && !allowed.includes(providerName)) {
      throw new FlareBaseError(400, `OAuth provider ${providerName} is not enabled.`, undefined, 'feature-not-enabled');
    }

    const providerConfig = getOAuthProviderConfig(configObj, providerName);
    if (!providerConfig) {
      throw new FlareBaseError(500, `OAuth provider ${providerName} is not configured.`, undefined, 'internal-error');
    }

    // Pre-fetch OIDC discovery document (must happen before getAuthorizationUrl)
    if (providerName.startsWith('oidc:') && (providerConfig as OIDCProviderConfig).issuer) {
      validateOIDCProviderSecurity(
        providerConfig as OIDCProviderConfig,
        configObj.release === true,
      );
      await prefetchOIDCDiscovery((providerConfig as OIDCProviderConfig).issuer);
    }
    const provider = createOAuthProvider(providerName, providerConfig);
    const state = generateState();
    const redirectUri = `${getBaseUrl(c)}/api/auth/oauth/${providerName}/callback`;

    // PKCE for providers that require or strongly prefer it.
    let codeChallenge: string | undefined;
    let codeVerifier: string | undefined;
    if (providerName === 'google' || providerName === 'x' || providerName === 'microsoft' || providerName.startsWith('oidc:')) {
      const pkce = await generatePKCE();
      codeChallenge = pkce.codeChallenge;
      codeVerifier = pkce.codeVerifier;
    }

    // Determine if captcha was verified for this request
    let captchaPassed = false;
    try {
      if (getOAuthRuntimeConfig(c.env).captcha) {
        captchaPassed = true;
      }
    } catch { /* ignore */ }

    const browserGeneration = ensureOAuthBrowserGeneration(c);

    // Store callback authority in the strongly consistent coordinator.
    await getOAuthStateCoordinator(c.env).put(
      oauthStateKey(providerName, state),
      JSON.stringify({
        provider: providerName,
        redirectUri,
        codeVerifier: codeVerifier || null,
        appRedirectUrl,
        oauthRecoveryNonce,
        browserGeneration,
        authTransport: cookieTransport ? 'cookie' : 'body',
        ...(captchaPassed ? { captcha_passed: true } : {}),
      }),
      300,
    );

    // Account linking mutates the initiating user before any app callback can
    // validate a client nonce, so bind every transport to this browser.
    setOAuthStateCookie(c, state, { crossSitePost: providerName === 'apple' });

    const authUrl = provider.getAuthorizationUrl(state, redirectUri, codeChallenge);
    return c.redirect(authUrl);
  });

  // ─── GET /api/auth/oauth/:provider/callback — Handle OAuth callback ───

  const oauthCallback = createRoute({
    operationId: 'oauthCallback',
    method: 'get',
    path: '/{provider}/callback',
    tags: ['client'],
    summary: 'OAuth callback',
    request: {
      params: z.object({ provider: z.string().max(128) }),
      query: oauthCallbackQuerySchema,
    },
    responses: {
      200: { description: 'Authentication result', content: { 'application/json': { schema: jsonResponseSchema } } },
      302: { description: 'Redirect to the client application' },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  const oauthCallbackPost = createRoute({
    operationId: 'oauthCallbackPost',
    method: 'post',
    path: '/{provider}/callback',
    tags: ['client'],
    summary: 'OAuth form-post callback',
    request: {
      params: z.object({ provider: z.string() }),
      body: {
        required: true,
        content: { 'application/x-www-form-urlencoded': { schema: oauthCallbackFormSchema } },
      },
    },
    responses: {
      200: { description: 'Authentication result', content: { 'application/json': { schema: jsonResponseSchema } } },
      302: { description: 'Redirect to the client application' },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  const oauthExchange = createRoute({
    operationId: 'oauthExchange',
    method: 'post',
    path: '/exchange',
    tags: ['client'],
    summary: 'Atomically exchange a verified OAuth callback ticket',
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: oauthCompletionBodySchema } },
      },
    },
    responses: {
      200: { description: 'Authentication result', content: { 'application/json': { schema: jsonResponseSchema } } },
      201: { description: 'Created authentication result', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired completion ticket', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  oauthRoute.openapi(oauthExchange, async (c) => {
    const body = c.req.valid('json') as z.infer<typeof oauthCompletionBodySchema>;
    const requestedTransport = isCookieAuthTransport(c) ? 'cookie' : 'body';
    const currentBrowserGeneration = requestedTransport === 'cookie'
      ? readOAuthBrowserGeneration(c)
      : null;
    if (requestedTransport === 'cookie' && !currentBrowserGeneration) {
      throw new FlareBaseError(409, 'The browser session changed during OAuth completion.', undefined, 'auth-state-changed');
    }
    const storageKey = await completionStorageKey('oauth:exchange', [
      body.ticket,
      body.oauthRecoveryNonce,
      requestedTransport,
      null,
    ]);
    const claim = await claimCompletionWithWait(c.env, storageKey);
    if (claim.status === 'missing') {
      throw new FlareBaseError(400, 'Invalid or expired OAuth completion ticket.', undefined, 'invalid-token');
    }
    if (claim.status === 'completed') {
      const cached = parseCachedCompletion(claim.value, 'signin');
      assertCachedBrowserGeneration(cached, requestedTransport, currentBrowserGeneration);
      return oauthCompletionResponse(c, cached);
    }

    const heartbeat = startCompletionLeaseHeartbeat(c.env, storageKey, claim.claimId);
    try {
      let completion: OAuthSignInCompletion;
      try {
        completion = JSON.parse(claim.value) as OAuthSignInCompletion;
      } catch {
        throw new FlareBaseError(400, 'Invalid OAuth completion ticket.', undefined, 'invalid-token');
      }
      if (completion.kind !== 'signin' || !isSupportedProvider(completion.provider)) {
        throw new FlareBaseError(400, 'Invalid OAuth completion ticket.', undefined, 'invalid-token');
      }
      assertCompletionBinding(c, completion, body.oauthRecoveryNonce);
      if (
        completion.authTransport === 'cookie'
        && (!completion.browserGeneration
          || !verifyOAuthBrowserGeneration(c, completion.browserGeneration))
      ) {
        throw new FlareBaseError(409, 'The browser session changed during OAuth completion.', undefined, 'auth-state-changed');
      }
      const newUserId = completion.newUserId ?? generateId();
      if (!completion.newUserId) {
        completion.newUserId = newUserId;
        await getOAuthStateCoordinator(c.env).checkpoint(storageKey, claim.claimId, JSON.stringify(completion));
      }
      const lifecycleHooks = createOAuthLifecycleHooks(
        c,
        completion,
        () => getOAuthStateCoordinator(c.env).checkpoint(storageKey, claim.claimId, JSON.stringify(completion)),
      );
      const result = await processOAuthCallback(
        c.env,
        completion.provider,
        normalizeOAuthUserInfo(completion.userInfo),
        c.req.raw,
        completionSessionId(storageKey),
        newUserId,
        lifecycleHooks,
      );
      const mfaRequired = isOAuthMfaRequired(result);
      const status = !mfaRequired && result.created ? 201 : 200;
      const finalBrowserGeneration = !mfaRequired && completion.authTransport === 'cookie'
        ? generateState()
        : undefined;
      const cached: CachedOAuthCompletionResult = {
        version: 1,
        kind: 'signin',
        result,
        status,
        ...(completion.authTransport === 'cookie' && completion.browserGeneration
          ? {
              acceptedBrowserGenerations: finalBrowserGeneration
                ? [completion.browserGeneration, finalBrowserGeneration]
                : [completion.browserGeneration],
            }
          : {}),
      };
      await heartbeat.assertAndRenew();
      await getOAuthStateCoordinator(c.env).complete(
        storageKey,
        claim.claimId,
        JSON.stringify(cached),
        OAUTH_COMPLETION_TTL_SECONDS,
      );
      if (!mfaRequired) {
        scheduleOAuthAfterLifecycleHook(
          c,
          result.created ? 'signUp' : 'signIn',
          result.user,
          completion.provider,
        );
      }
      return oauthCompletionResponse(c, cached);
    } catch (error) {
      await heartbeat.stop();
      await getOAuthStateCoordinator(c.env).release(storageKey, claim.claimId).catch(() => undefined);
      throw error;
    } finally {
      await heartbeat.stop();
    }
  });

  async function handleOAuthCallback(c: Context<HonoEnv>, input: OAuthCallbackInput) {
    c.header('Referrer-Policy', 'no-referrer');
    const providerName = c.req.param('provider')!;
    validateOAuthCallbackInput(input);
    if (!isSupportedProvider(providerName)) {
      throw new FlareBaseError(400, `Unsupported OAuth provider: ${providerName}`, undefined, 'validation-failed');
    }
    const { code, state, error } = input;
    const stateCookieOptions = { crossSitePost: providerName === 'apple' };

    if (error) {
      if (state) {
        if (!verifyOAuthStateCookie(c, state)) {
          throw new FlareBaseError(400, 'OAuth state is not bound to this browser.', undefined, 'invalid-token');
        }
        const stateData = await getOAuthStateCoordinator(c.env).consume(oauthStateKey(providerName, state));
        if (stateData) {
          clearOAuthStateCookie(c, state, stateCookieOptions);
          // A provider error is terminal for the exact state regardless of
          // provider/redirect validity. Consume before parsing or branching so a
          // malformed, mismatched, or JSON-only flow can never be replayed.
          const stored = JSON.parse(stateData) as {
            provider: string;
            appRedirectUrl?: string | null;
            oauthRecoveryNonce?: string | null;
            authTransport?: 'body' | 'cookie';
          };
          if (stored.provider === providerName && stored.appRedirectUrl) {
            return c.redirect(appendRedirectParams(stored.appRedirectUrl, {
              error,
              error_description: input.errorDescription || error,
              oauth_recovery_nonce: stored.oauthRecoveryNonce,
            }));
          }
        }
      }
      throw new FlareBaseError(400, `OAuth error: ${input.errorDescription || error}`, undefined, 'validation-failed');
    }
    if (!code || !state) {
      throw new FlareBaseError(400, 'Missing code or state parameter.', undefined, 'validation-failed');
    }

    // Require proof that the callback belongs to this browser before disclosing
    // provider configuration state. This check does not consume the one-shot
    // state, so a third party cannot burn the legitimate browser's flow.
    if (!verifyOAuthStateCookie(c, state)) {
      throw new FlareBaseError(400, 'OAuth state is not bound to this browser.', undefined, 'invalid-token');
    }

    // Configuration validation is independent of the one-shot state. Perform
    // it before consuming state so a broken release OIDC issuer cannot burn the
    // legitimate browser's flow merely by reaching the callback endpoint.
    const configObj = getOAuthRuntimeConfig(c.env);
    const providerConfig = getOAuthProviderConfig(configObj, providerName);
    if (!providerConfig) {
      throw new FlareBaseError(500, `OAuth provider ${providerName} is not configured.`, undefined, 'internal-error');
    }
    if (providerName.startsWith('oidc:')) {
      validateOIDCProviderSecurity(
        providerConfig as OIDCProviderConfig,
        configObj.release === true,
      );
    }

    // Browser proof precedes the strongly consistent one-shot consume.
    const stateData = await getOAuthStateCoordinator(c.env).consume(oauthStateKey(providerName, state));
    if (!stateData) {
      throw new FlareBaseError(400, 'Invalid or expired OAuth state.', undefined, 'invalid-token');
    }
    clearOAuthStateCookie(c, state, stateCookieOptions);

    const {
      provider: storedProvider,
      redirectUri,
      codeVerifier,
      captcha_passed,
      appRedirectUrl,
      oauthRecoveryNonce,
      authTransport,
      browserGeneration,
    } = JSON.parse(stateData) as {
      provider: string;
      redirectUri: string;
      codeVerifier: string | null;
      captcha_passed?: boolean;
      appRedirectUrl?: string | null;
      oauthRecoveryNonce?: string | null;
      authTransport?: 'body' | 'cookie';
      browserGeneration?: string;
    };
    if (storedProvider !== providerName) {
      throw new FlareBaseError(400, 'OAuth state provider mismatch.', undefined, 'validation-failed');
    }
    if (!browserGeneration || !verifyOAuthBrowserGeneration(c, browserGeneration)) {
      throw new FlareBaseError(400, 'OAuth flow was superseded by browser sign-out.', undefined, 'invalid-token');
    }
    await ensureAuthActionAllowed(c, 'oauthCallback', { provider: providerName, state });
    // Verify captcha was passed during OAuth initiation. A valid Service Key
    // bypasses captcha, but mere presence of the header must not — validate it.
    if (getOAuthRuntimeConfig(c.env).captcha && !captcha_passed) {
      let bypass = false;
      const provided = resolveServiceKeyCandidate(c.req, c.get('serviceKeyToken') as string | null | undefined);
      if (provided) {
        try {
          const { result } = validateKey(
            provided,
            'auth:*:*:bypass',
            parseConfig(c.env),
            c.env as never,
            undefined,
            buildConstraintCtx((c.env ?? {}) as { ENVIRONMENT?: string }, c.req),
          );
          bypass = result === 'valid';
        } catch {
          bypass = false;
        }
      }
      if (!bypass) {
        throw new FlareBaseError(403, 'Captcha verification required for OAuth.', undefined, 'forbidden');
      }
    }

    const provider = createOAuthProvider(providerName, providerConfig);

    // Exchange code for tokens
    const tokens = normalizeOAuthTokens(
      await provider.exchangeCode(code, redirectUri, codeVerifier || undefined),
      providerName,
    );

    // Get user info
    let userInfo: OAuthUserInfo;
    if (providerName === 'apple' && tokens.idToken) {
      userInfo = await verifyAppleIdToken(tokens.idToken, providerConfig.clientId, state);
      const displayName = parseAppleFormDisplayName(input.appleUser);
      if (displayName) userInfo = { ...userInfo, displayName };
    } else if (providerName.startsWith('oidc:')) {
      if (!tokens.idToken) throw new FlareBaseError(400, 'OIDC token response is missing id_token.');
      const verifiedClaims = await verifyOIDCIdToken(
        tokens.idToken,
        providerConfig as OIDCProviderConfig,
        state,
      );
      userInfo = await provider.getUserInfo(tokens.accessToken);
      try {
        assertOIDCUserInfoSubject(verifiedClaims, userInfo);
      } catch {
        throw new FlareBaseError(400, 'OIDC id_token and userinfo subject mismatch.', undefined, 'invalid-token');
      }
    } else {
      // Generic OIDC deliberately uses the provider's authenticated userinfo
      // endpoint. Decoding an id_token without JWKS/issuer/audience verification
      // must never drive email auto-linking.
      userInfo = await provider.getUserInfo(tokens.accessToken);
    }
    userInfo = normalizeOAuthUserInfo(userInfo);

    if (appRedirectUrl) {
      // App callbacks receive no bearer credentials and create no server session.
      // The SDK first validates/scrubs its local nonce+epoch, then atomically
      // exchanges this short-lived one-time ticket.
      const ticket = generateState();
      const completionTransport = authTransport === 'cookie' ? 'cookie' : 'body';
      const storageKey = await completionStorageKey('oauth:exchange', [
        ticket,
        oauthRecoveryNonce,
        completionTransport,
        null,
      ]);
      await getOAuthStateCoordinator(c.env).put(storageKey, JSON.stringify({
        kind: 'signin',
        provider: providerName,
        userInfo: ticketUserInfo(userInfo),
        newUserId: generateId(),
        oauthRecoveryNonce: oauthRecoveryNonce ?? null,
        authTransport: completionTransport,
        browserGeneration,
      } satisfies OAuthSignInCompletion), OAUTH_COMPLETION_TTL_SECONDS);
      return c.redirect(appendRedirectParams(appRedirectUrl, {
        oauth_exchange_ticket: ticket,
        auth_transport: authTransport === 'cookie' ? 'cookie' : 'body',
        oauth_recovery_nonce: oauthRecoveryNonce,
      }));
    }
    // Direct server-terminated OAuth (no app redirect) can issue immediately.
    const newUserId = generateId();
    const result = await processOAuthCallback(
      c.env,
      providerName,
      userInfo,
      c.req.raw,
      undefined,
      newUserId,
      createOAuthLifecycleHooks(c, undefined, undefined, providerName),
    );
    if (isOAuthMfaRequired(result)) {
      const { created: _created, ...challengePayload } = result;
      return c.json(challengePayload, 200);
    }
    scheduleOAuthAfterLifecycleHook(c, result.created ? 'signUp' : 'signIn', result.user, providerName);
    return authTransport === 'cookie'
      ? cookieSessionResponse(c, result, result.created ? 201 : 200)
      : c.json(result, result.created ? 201 : 200);
  }

  oauthRoute.openapi(oauthCallback, (c) => {
    const query = c.req.valid('query') as z.infer<typeof oauthCallbackQuerySchema>;
    return handleOAuthCallback(c, {
      code: query.code,
      state: query.state,
      error: query.error,
      errorDescription: query.error_description,
    });
  });

  oauthRoute.openapi(oauthCallbackPost, (c) => {
    const form = c.req.valid('form') as z.infer<typeof oauthCallbackFormSchema>;
    return handleOAuthCallback(c, {
      code: form.code,
      state: form.state,
      error: form.error,
      errorDescription: form.error_description,
      appleUser: form.user,
    });
  });

}
