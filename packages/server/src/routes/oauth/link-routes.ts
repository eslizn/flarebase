import { getOAuthStateCoordinator } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Context } from 'hono';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { appendRedirectParams, parseClientRedirectInput } from '../../lib/auth-redirect.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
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
import * as authView from '../../lib/auth-view.js';
import {
  applyAuthNoStore,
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
  OAUTH_RECOVERY_NONCE_PATTERN,
  OAuthCallbackInput,
  OAuthLinkCompletion,
  assertCachedBrowserGeneration,
  assertCompletionBinding,
  claimCompletionWithWait,
  completionSessionId,
  completionStorageKey,
  generateState,
  getAuthDb,
  getBaseUrl,
  getOAuthRuntimeConfig,
  normalizeOAuthTokens,
  normalizeOAuthUserInfo,
  normalizeOptionalEmptyJsonBody,
  oauthCallbackFormSchema,
  oauthCallbackQuerySchema,
  oauthCompletionBodySchema,
  oauthCompletionResponse,
  oauthLinkStartBodySchema,
  oauthLinkStateKey,
  parseAppleFormDisplayName,
  parseCachedCompletion,
  parseOAuthRecoveryNonce,
  startCompletionLeaseHeartbeat,
  ticketUserInfo,
  validateOAuthCallbackInput,
} from './shared.js';
import { processAttachOAuthCallback, processLinkOAuthCallback } from './callback-core.js';

export function registerOAuthLinkRoutes(oauthRoute: RelaxedInstance<HonoEnv>): void {
  // ─── POST /api/auth/oauth/link/:provider — Start anonymous→OAuth linking ───

  const oauthLinkStart = createRoute({
    operationId: 'oauthLinkStart',
    method: 'post',
    path: '/link/{provider}',
    tags: ['client'],
    summary: 'Start OAuth account linking',
    middleware: normalizeOptionalEmptyJsonBody,
    request: {
      params: z.object({ provider: z.string() }),
      body: {
        required: false,
        content: { 'application/json': { schema: oauthLinkStartBodySchema } },
      },
    },
    responses: {
      200: { description: 'Redirect URL', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  oauthRoute.openapi(oauthLinkStart, async (c) => {
    const providerName = c.req.param('provider')!;
    const cookieTransport = isCookieAuthTransport(c);
    const body = (c.req.valid('json') ?? null) as z.infer<typeof oauthLinkStartBodySchema> | null;
    const redirect = parseClientRedirectInput(c.env, body, c.req.raw);
    const appRedirectUrl = redirect.redirectUrl;
    const oauthRecoveryNonce = parseOAuthRecoveryNonce(body?.oauthRecoveryNonce);

    if (!isSupportedProvider(providerName)) {
      throw new FlareBaseError(400, `Unsupported OAuth provider: ${providerName}`, undefined, 'validation-failed');
    }

    // Verify JWT — user must be authenticated.
    const auth = c.get('auth') as { id: string; sessionId?: string; isAnonymous: boolean } | null;
    if (!auth) {
      throw new FlareBaseError(401, 'Authentication required.', undefined, 'unauthenticated');
    }
    if (!auth.sessionId) {
      throw new FlareBaseError(401, 'A session-bound access token is required for OAuth linking.', undefined, 'unauthenticated');
    }

    const userId = auth.id;
    await ensureAuthActionAllowed(c, 'oauthLinkStart', { provider: providerName, userId });

    const currentUser = await getAuthDb(c).getUserById(userId);
    if (!currentUser) {
      throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    }
    if (authView.isUserDisabled(currentUser)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }

    // Check if provider is allowed
    const configObj2 = getOAuthRuntimeConfig(c.env);
    const allowed2 = getAllowedOAuthProviders(configObj2);
    if (allowed2.length > 0 && !allowed2.includes(providerName)) {
      throw new FlareBaseError(400, `OAuth provider ${providerName} is not enabled.`, undefined, 'feature-not-enabled');
    }

    const providerConfig2 = getOAuthProviderConfig(configObj2, providerName);
    if (!providerConfig2) {
      throw new FlareBaseError(500, `OAuth provider ${providerName} is not configured.`, undefined, 'internal-error');
    }

    const provider = createOAuthProvider(providerName, providerConfig2);
    const state = generateState();
    if (providerName.startsWith('oidc:')) {
      validateOIDCProviderSecurity(
        providerConfig2 as OIDCProviderConfig,
        configObj2.release === true,
      );
      await prefetchOIDCDiscovery((providerConfig2 as OIDCProviderConfig).issuer);
    }
    const redirectUri = `${getBaseUrl(c)}/api/auth/oauth/link/${providerName}/callback`;
    const linkMode = auth.isAnonymous ? 'anonymous-upgrade' : 'attach-oauth';
    const linkBrowserGeneration = cookieTransport ? ensureOAuthBrowserGeneration(c) : undefined;

    // PKCE for providers that require or strongly prefer it.
    let codeChallenge: string | undefined;
    let codeVerifier: string | undefined;
    if (providerName === 'google' || providerName === 'x' || providerName === 'microsoft' || providerName.startsWith('oidc:')) {
      const pkce = await generatePKCE();
      codeChallenge = pkce.codeChallenge;
      codeVerifier = pkce.codeVerifier;
    }

    await getOAuthStateCoordinator(c.env).put(
      oauthLinkStateKey(providerName, state),
      JSON.stringify({
        provider: providerName,
        redirectUri,
        codeVerifier: codeVerifier || null,
        appRedirectUrl,
        oauthRecoveryNonce,
        linkUserId: userId,
        linkSessionId: auth.sessionId,
        linkMode,
        appState: redirect.state,
        authTransport: cookieTransport ? 'cookie' : 'body',
        browserGeneration: linkBrowserGeneration,
      }),
      300,
    );

    const authUrl = provider.getAuthorizationUrl(state, redirectUri, codeChallenge);
    const continueTicket = generateState();
    await getOAuthStateCoordinator(c.env).put(
      `oauth:link-continue:${continueTicket}`,
      JSON.stringify({ provider: providerName, state, authUrl }),
      60,
    );
    const continueUrl = new URL(
      `/api/auth/oauth/link/${encodeURIComponent(providerName)}/continue`,
      getBaseUrl(c),
    );
    continueUrl.searchParams.set('ticket', continueTicket);
    applyAuthNoStore(c);
    c.header('Referrer-Policy', 'no-referrer');
    return c.json({ redirectUrl: continueUrl.toString() });
  });

  const oauthLinkContinue = createRoute({
    operationId: 'oauthLinkContinue',
    method: 'get',
    path: '/link/{provider}/continue',
    tags: ['client'],
    summary: 'Continue OAuth account linking in the system browser',
    request: {
      params: z.object({ provider: z.string() }),
      query: z.object({ ticket: z.string().regex(OAUTH_RECOVERY_NONCE_PATTERN) }),
    },
    responses: {
      302: { description: 'Redirect to the OAuth provider' },
      400: { description: 'Invalid or expired continuation', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  oauthRoute.openapi(oauthLinkContinue, async (c) => {
    const providerName = c.req.param('provider')!;
    const ticket = c.req.query('ticket');
    if (!ticket || !OAUTH_RECOVERY_NONCE_PATTERN.test(ticket)) {
      throw new FlareBaseError(400, 'Invalid OAuth link continuation.', undefined, 'invalid-token');
    }
    const key = `oauth:link-continue:${ticket}`;
    const raw = await getOAuthStateCoordinator(c.env).consume(key);
    if (!raw) {
      throw new FlareBaseError(400, 'Invalid or expired OAuth link continuation.', undefined, 'invalid-token');
    }
    // Consume before parsing/branching so a malformed ticket can never replay.
    const continuation = JSON.parse(raw) as { provider?: unknown; state?: unknown; authUrl?: unknown };
    if (
      continuation.provider !== providerName
      || typeof continuation.state !== 'string'
      || typeof continuation.authUrl !== 'string'
    ) {
      throw new FlareBaseError(400, 'Invalid OAuth link continuation.', undefined, 'invalid-token');
    }
    setOAuthStateCookie(c, continuation.state, { crossSitePost: providerName === 'apple' });
    applyAuthNoStore(c);
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(continuation.authUrl);
  });

  // ─── GET /api/auth/oauth/link/:provider/callback — Handle link OAuth callback ───

  const oauthLinkCallback = createRoute({
    operationId: 'oauthLinkCallback',
    method: 'get',
    path: '/link/{provider}/callback',
    tags: ['client'],
    summary: 'OAuth link callback',
    request: {
      params: z.object({ provider: z.string().max(128) }),
      query: oauthCallbackQuerySchema,
    },
    responses: {
      200: { description: 'Link result', content: { 'application/json': { schema: jsonResponseSchema } } },
      302: { description: 'Redirect after linking' },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  const oauthLinkCallbackPost = createRoute({
    operationId: 'oauthLinkCallbackPost',
    method: 'post',
    path: '/link/{provider}/callback',
    tags: ['client'],
    summary: 'OAuth link form-post callback',
    request: {
      params: z.object({ provider: z.string() }),
      body: {
        required: true,
        content: { 'application/x-www-form-urlencoded': { schema: oauthCallbackFormSchema } },
      },
    },
    responses: {
      200: { description: 'Link result', content: { 'application/json': { schema: jsonResponseSchema } } },
      302: { description: 'Redirect after linking' },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  const oauthLinkComplete = createRoute({
    operationId: 'oauthLinkComplete',
    method: 'post',
    path: '/complete/link',
    tags: ['client'],
    summary: 'Complete OAuth account linking for the current authenticated user',
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: oauthCompletionBodySchema } },
      },
    },
    responses: {
      200: { description: 'Link result', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid or expired completion ticket', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Initiating account changed', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  oauthRoute.openapi(oauthLinkComplete, async (c) => {
    const auth = c.get('auth') as { id: string; sessionId?: string; isAnonymous?: boolean } | null;
    if (!auth) {
      // Do not consume while signed out: no unauthenticated request can burn a
      // legitimate authenticated completion ticket.
      throw new FlareBaseError(401, 'Authentication required.', undefined, 'unauthenticated');
    }
    if (!auth.sessionId) {
      throw new FlareBaseError(401, 'A session-bound access token is required for OAuth linking.', undefined, 'unauthenticated');
    }
    const body = c.req.valid('json') as z.infer<typeof oauthCompletionBodySchema>;
    const requestedTransport = isCookieAuthTransport(c) ? 'cookie' : 'body';
    const currentBrowserGeneration = requestedTransport === 'cookie'
      ? readOAuthBrowserGeneration(c)
      : null;
    if (requestedTransport === 'cookie' && !currentBrowserGeneration) {
      throw new FlareBaseError(409, 'The browser session changed during OAuth linking.', undefined, 'auth-state-changed');
    }
    const storageKey = await completionStorageKey('oauth:link-complete', [
      body.ticket,
      body.oauthRecoveryNonce,
      requestedTransport,
      auth.id,
      null,
    ]);
    const claim = await claimCompletionWithWait(c.env, storageKey);
    if (claim.status === 'missing') {
      throw new FlareBaseError(400, 'Invalid or expired OAuth link completion ticket.', undefined, 'invalid-token');
    }
    if (claim.status === 'completed') {
      const cached = parseCachedCompletion(claim.value, 'link');
      assertCachedBrowserGeneration(cached, requestedTransport, currentBrowserGeneration);
      if (!auth.sessionId || !cached.acceptedLinkSessionIds?.includes(auth.sessionId)) {
        throw new FlareBaseError(
          409,
          'The authenticated session changed during OAuth linking.',
          undefined,
          'auth-state-changed',
        );
      }
      return oauthCompletionResponse(c, cached);
    }

    const heartbeat = startCompletionLeaseHeartbeat(c.env, storageKey, claim.claimId);
    try {
      let completion: OAuthLinkCompletion;
      try {
        completion = JSON.parse(claim.value) as OAuthLinkCompletion;
      } catch {
        throw new FlareBaseError(400, 'Invalid OAuth link completion ticket.', undefined, 'invalid-token');
      }
      if (completion.kind !== 'link' || !isSupportedProvider(completion.provider)) {
        throw new FlareBaseError(400, 'Invalid OAuth link completion ticket.', undefined, 'invalid-token');
      }
      assertCompletionBinding(c, completion, body.oauthRecoveryNonce);
      if (
        completion.authTransport === 'cookie'
        && (!completion.browserGeneration
          || !verifyOAuthBrowserGeneration(c, completion.browserGeneration))
      ) {
        throw new FlareBaseError(409, 'The browser session changed during OAuth linking.', undefined, 'auth-state-changed');
      }
      if (auth.id !== completion.linkUserId || !auth.sessionId || auth.sessionId !== completion.linkSessionId) {
        throw new FlareBaseError(
          409,
          'The authenticated account changed during OAuth linking.',
          undefined,
          'auth-state-changed',
        );
      }
      const userInfo = normalizeOAuthUserInfo(completion.userInfo);
      const authDb = getAuthDb(c);
      const currentUser = await authDb.getUserById(auth.id);
      const expectedAnonymous = completion.linkMode === 'anonymous-upgrade';
      const currentAnonymous = currentUser ? Boolean(Number(currentUser.isAnonymous)) : null;
      const linkedOwner = await authDb.lookupOAuth(
        completion.provider,
        userInfo.providerUserId,
      );
      const sameOwnerAlreadyFinalized = linkedOwner?.userId === completion.linkUserId;
      const recoverableFinalizedMutation = sameOwnerAlreadyFinalized
        && completion.identityMutationStarted === true;
      const completedAnonymousUpgrade = expectedAnonymous
        && currentUser
        && currentAnonymous === false
        && recoverableFinalizedMutation;
      if (
        !currentUser
        || authView.isUserDisabled(currentUser)
        || (currentAnonymous !== expectedAnonymous && !completedAnonymousUpgrade)
      ) {
        throw new FlareBaseError(
          409,
          'The initiating account state changed during OAuth linking.',
          undefined,
          'auth-state-changed',
        );
      }
      const initiatingSession = await authDb.getSessionOwner(completion.linkSessionId);
      const initiatingSessionValid = initiatingSession?.userId === completion.linkUserId
        && new Date(String(initiatingSession.expiresAt ?? '')).getTime() > Date.now();
      if (!initiatingSessionValid && !recoverableFinalizedMutation) {
        throw new FlareBaseError(
          409,
          'The initiating session was revoked during OAuth linking.',
          undefined,
          'auth-state-changed',
        );
      }
      if (!sameOwnerAlreadyFinalized && !completion.identityMutationStarted) {
        completion.identityMutationStarted = true;
        await getOAuthStateCoordinator(c.env).checkpoint(storageKey, claim.claimId, JSON.stringify(completion));
      }
      await ensureAuthActionAllowed(c, 'oauthLinkCallback', {
        provider: completion.provider,
        linkUserId: completion.linkUserId,
      });
      const deterministicSessionId = completionSessionId(storageKey);
      const result = completion.linkMode === 'attach-oauth'
        ? await processAttachOAuthCallback(
            c.env,
            completion.provider,
            userInfo,
            completion.linkUserId,
            c.req.raw,
            deterministicSessionId,
          )
        : await processLinkOAuthCallback(
            c.env,
            completion.provider,
            userInfo,
            completion.linkUserId,
            c.req.raw,
            deterministicSessionId,
          );
      const finalBrowserGeneration = completion.authTransport === 'cookie' ? generateState() : undefined;
      const cached: CachedOAuthCompletionResult = {
        version: 1,
        kind: 'link',
        result,
        status: 200,
        acceptedLinkSessionIds: [completion.linkSessionId, result.sessionId],
        ...(completion.browserGeneration && finalBrowserGeneration
          ? { acceptedBrowserGenerations: [completion.browserGeneration, finalBrowserGeneration] }
          : {}),
      };
      await heartbeat.assertAndRenew();
      await getOAuthStateCoordinator(c.env).complete(
      storageKey,
        claim.claimId,
        JSON.stringify(cached),
        OAUTH_COMPLETION_TTL_SECONDS,
      );
      return oauthCompletionResponse(c, cached);
    } catch (error) {
      await heartbeat.stop();
      await getOAuthStateCoordinator(c.env).release(storageKey, claim.claimId).catch(() => undefined);
      throw error;
    } finally {
      await heartbeat.stop();
    }
  });

  async function handleOAuthLinkCallback(c: Context<HonoEnv>, input: OAuthCallbackInput) {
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
        const stateData = await getOAuthStateCoordinator(c.env).consume(oauthLinkStateKey(providerName, state));
        if (stateData) {
          clearOAuthStateCookie(c, state, stateCookieOptions);
          // Link-state errors obey the same one-shot rule as sign-in state.
          const stored = JSON.parse(stateData) as {
            provider: string;
            appState?: string | null;
            appRedirectUrl?: string | null;
            oauthRecoveryNonce?: string | null;
            authTransport?: 'body' | 'cookie';
          };
          if (stored.provider === providerName && stored.appRedirectUrl) {
            return c.redirect(appendRedirectParams(stored.appRedirectUrl, {
              error,
              error_description: input.errorDescription || error,
              state: stored.appState ?? undefined,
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
    if (!verifyOAuthStateCookie(c, state)) {
      throw new FlareBaseError(400, 'OAuth state is not bound to this browser.', undefined, 'invalid-token');
    }

    const stateData = await getOAuthStateCoordinator(c.env).consume(oauthLinkStateKey(providerName, state));
    if (!stateData) {
      throw new FlareBaseError(400, 'Invalid or expired OAuth link state.', undefined, 'invalid-token');
    }
    clearOAuthStateCookie(c, state, stateCookieOptions);

    const {
      provider: storedProvider,
      redirectUri,
      codeVerifier,
      linkUserId,
      linkSessionId,
      appRedirectUrl,
      oauthRecoveryNonce,
      linkMode,
      appState,
      authTransport,
      browserGeneration,
    } = JSON.parse(stateData) as {
      provider: string;
      redirectUri: string;
      codeVerifier: string | null;
      linkUserId: string;
      linkSessionId: string;
      linkMode?: 'anonymous-upgrade' | 'attach-oauth';
      appState?: string | null;
      appRedirectUrl?: string | null;
      oauthRecoveryNonce?: string | null;
      authTransport?: 'body' | 'cookie';
      browserGeneration?: string;
    };
    if (storedProvider !== providerName) {
      throw new FlareBaseError(400, 'OAuth state provider mismatch.', undefined, 'validation-failed');
    }
    if (
      authTransport === 'cookie'
      && (!browserGeneration || !verifyOAuthBrowserGeneration(c, browserGeneration))
    ) {
      throw new FlareBaseError(409, 'The browser session changed during OAuth linking.', undefined, 'auth-state-changed');
    }
    await ensureAuthActionAllowed(c, 'oauthLinkCallback', {
      provider: providerName,
      state,
      linkUserId,
      linkSessionId,
    });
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
      userInfo = await provider.getUserInfo(tokens.accessToken);
    }

    userInfo = normalizeOAuthUserInfo(userInfo);

    const completionTicket = generateState();
    const completionTransport = authTransport === 'cookie' ? 'cookie' : 'body';
    const storageKey = await completionStorageKey('oauth:link-complete', [
      completionTicket,
      oauthRecoveryNonce,
      completionTransport,
      linkUserId,
      null,
    ]);
    await getOAuthStateCoordinator(c.env).put(storageKey, JSON.stringify({
      kind: 'link',
      provider: providerName,
      userInfo: ticketUserInfo(userInfo),
      linkUserId,
      linkSessionId,
      linkMode: linkMode === 'attach-oauth' ? 'attach-oauth' : 'anonymous-upgrade',
      oauthRecoveryNonce: oauthRecoveryNonce ?? null,
      authTransport: completionTransport,
      browserGeneration,
    } satisfies OAuthLinkCompletion), OAUTH_COMPLETION_TTL_SECONDS);
    if (appRedirectUrl) {
      return c.redirect(appendRedirectParams(appRedirectUrl, {
        oauth_link_ticket: completionTicket,
        auth_transport: authTransport === 'cookie' ? 'cookie' : 'body',
        state: appState ?? undefined,
        oauth_recovery_nonce: oauthRecoveryNonce,
      }));
    }
    return c.json({
      completionTicket,
      oauthRecoveryNonce: oauthRecoveryNonce ?? undefined,
      state: appState ?? undefined,
    });
  }

  oauthRoute.openapi(oauthLinkCallback, (c) => {
    const query = c.req.valid('query') as z.infer<typeof oauthCallbackQuerySchema>;
    return handleOAuthLinkCallback(c, {
      code: query.code,
      state: query.state,
      error: query.error,
      errorDescription: query.error_description,
    });
  });

  oauthRoute.openapi(oauthLinkCallbackPost, (c) => {
    const form = c.req.valid('form') as z.infer<typeof oauthCallbackFormSchema>;
    return handleOAuthLinkCallback(c, {
      code: form.code,
      state: form.state,
      error: form.error,
      errorDescription: form.error_description,
      appleUser: form.user,
    });
  });

}
