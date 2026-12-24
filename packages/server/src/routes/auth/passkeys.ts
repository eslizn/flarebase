import { requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { ensureAuthActionAllowed } from '../../lib/auth-helpers.js';
import { createSessionAndTokens } from '../../lib/auth-session-issuer.js';
import { generateId } from '../../lib/uuid.js';
import { getWorkerUrl } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { sessionResponse } from '../../lib/auth-session-cookie.js';
import {
  executeAuthHook,
  getAuthDb,
  getClientIP,
  getIdentityState,
  getMfaConfig,
  getPasskeysConfig,
  issueMfaTicket,
  requireAuth,
  requireWebAuthnBase64Url,
} from './shared.js';

export function registerAuthPasskeysRoutes(authRoute: RelaxedInstance<HonoEnv>): void {
  // ─── Passkeys/WebAuthn ────────────────────────────────────────────────────────

  // POST /passkeys/register-options — authenticated, generate registration options
  const passkeysRegisterOptions = createRoute({
    operationId: 'authPasskeysRegisterOptions',
    method: 'post',
    path: '/passkeys/register-options',
    tags: ['client'],
    summary: 'Generate passkey registration options',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(passkeysRegisterOptions, async (c) => {
    const userId = requireAuth(c.get('auth'));
    await ensureAuthActionAllowed(c, 'passkeysRegisterOptions', { userId });
    const db = getAuthDb(c);
    const passkeysConfig = getPasskeysConfig(c.env);
    if (!passkeysConfig?.enabled) throw new FlareBaseError(400, 'Passkeys are not enabled.', undefined, 'feature-not-enabled');

    const { generateRegistrationOptions } = await import('@simplewebauthn/server');

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');

    // Gather existing credentials for exclusion
    const existingCreds = await db.listWebAuthnCredentials(userId);

    const options = await generateRegistrationOptions({
      rpName: passkeysConfig.rpName,
      rpID: passkeysConfig.rpID,
      userName: (user.email as string) || userId,
      userDisplayName: (user.displayName as string) || (user.email as string) || '',
      excludeCredentials: existingCreds.map((cred) => ({
        id: cred.credentialId,
        transports: cred.transports ? JSON.parse(cred.transports) : undefined,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
      attestationType: 'none',
    });

    try {
      await db.storeWebAuthnChallenge({
        challenge: options.challenge,
        kind: 'registration',
        userId,
        ttlSeconds: 300,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'WEBAUTHN_CHALLENGE_CAPACITY') {
        throw new FlareBaseError(429, 'Too many active passkey challenges. Try again shortly.', undefined, 'rate-limited');
      }
      throw error;
    }

    return c.json({ options });
  });

  // POST /passkeys/register — authenticated, verify registration and store credential
  const passkeysRegister = createRoute({
    operationId: 'authPasskeysRegister',
    method: 'post',
    path: '/passkeys/register',
    tags: ['client'],
    summary: 'Verify and store passkey registration',
    request: {
      body: { content: { 'application/json': { schema: z.object({}).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(passkeysRegister, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const db = getAuthDb(c);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = await c.req.json<{ response: any }>();
    if (!body.response) throw new FlareBaseError(400, 'Registration response is required.', undefined, 'invalid-input');
    await ensureAuthActionAllowed(c, 'passkeysRegister', { userId });

    const passkeysConfig = getPasskeysConfig(c.env);
    if (!passkeysConfig?.enabled) throw new FlareBaseError(400, 'Passkeys are not enabled.', undefined, 'feature-not-enabled');

    const { verifyRegistrationResponse } = await import('@simplewebauthn/server');

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');

    const clientDataJSON = requireWebAuthnBase64Url(
      body.response.response?.clientDataJSON,
      'clientDataJSON',
      1,
      131_072,
    );
    let registrationChallenge: string;
    try {
      const decoded = atob(clientDataJSON.replace(/-/g, '+').replace(/_/g, '/'));
      registrationChallenge = requireWebAuthnBase64Url(
        JSON.parse(decoded).challenge,
        'challenge',
        16,
        512,
      );
    } catch {
      throw new FlareBaseError(400, 'Invalid clientDataJSON.', undefined, 'invalid-input');
    }
    const challengeRecord = await db.getWebAuthnChallenge(registrationChallenge, 'registration');
    if (!challengeRecord || challengeRecord.userId !== userId) {
      throw new FlareBaseError(400, 'Challenge expired or not found. Please request new registration options.', undefined, 'challenge-expired');
    }

    const expectedOrigin = Array.isArray(passkeysConfig.origin) ? passkeysConfig.origin : [passkeysConfig.origin];

    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: registrationChallenge,
        expectedOrigin,
        expectedRPID: passkeysConfig.rpID,
        // Registration/auth options use userVerification: 'preferred', so server verification
        // must not silently upgrade that requirement to "required".
        requireUserVerification: false,
      });
    } catch (error) {
      throw new FlareBaseError(
        400,
        error instanceof Error ? error.message : 'Passkey registration verification failed.',
        undefined,
        'invalid-input',
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      throw new FlareBaseError(400, 'Registration verification failed.', undefined, 'invalid-input');
    }

    const { credential } = verification.registrationInfo;
    const credentialID = requireWebAuthnBase64Url(credential.id, 'credential ID', 1, 2_048);
    const { publicKey: credentialPublicKey, counter } = credential;
    const transports = body.response.response?.transports || [];

    // Convert credentialPublicKey Uint8Array to base64 for TEXT storage
    const pubKeyBase64 = btoa(String.fromCharCode(...credentialPublicKey));

    const credId = generateId();

    try {
      await db.createPasskeyIdentity({
        id: credId,
        userId,
        credentialId: credentialID,
        credentialPublicKey: pubKeyBase64,
        counter,
        transports: JSON.stringify(transports),
        registrationChallenge,
      });

    } catch (error) {
      console.error('[Passkeys] Failed to persist registered credential:', error);
      throw new FlareBaseError(
        500,
        error instanceof Error
          ? `Passkey registration persistence failed: ${error.message}`
          : 'Passkey registration persistence failed.',
        undefined,
        'internal-error',
      );
    }

    return c.json({ ok: true, credentialId: credentialID });
  });

  // POST /passkeys/auth-options — public, generate authentication options
  const passkeysAuthOptions = createRoute({
    operationId: 'authPasskeysAuthOptions',
    method: 'post',
    path: '/passkeys/auth-options',
    tags: ['client'],
    summary: 'Generate passkey authentication options',
    request: {
      body: { content: { 'application/json': { schema: z.object({
        email: z.string().optional(),
      }).passthrough() } }, required: false },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'User not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(passkeysAuthOptions, async (c) => {
    const db = getAuthDb(c);
    const passkeysConfig = getPasskeysConfig(c.env);
    if (!passkeysConfig?.enabled) throw new FlareBaseError(400, 'Passkeys are not enabled.', undefined, 'feature-not-enabled');

    const { generateAuthenticationOptions } = await import('@simplewebauthn/server');
    const body: { email?: string } = await c.req.json<{ email?: string }>().catch(() => ({}));
    const email = typeof body.email === 'string' ? body.email.toLowerCase().trim() : undefined;
    await ensureAuthActionAllowed(c, 'passkeysAuthOptions', email ? { email } : null);
    let userId: string | undefined;

    // If email is provided, look up the user to get their specific credentials
    if (email) {
      const emailLookup = await db.lookupEmail(email);
      if (!emailLookup) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
      userId = emailLookup.userId;
    }

    // Transport strings from DB are valid AuthenticatorTransportFuture values
    type TransportFuture = 'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb';
    let allowCredentials: { id: string; transports?: TransportFuture[] }[] | undefined;

    // If userId is provided, limit to that user's credentials
    if (userId) {
      const creds = await db.listWebAuthnCredentials(userId);
      if (creds.length === 0) throw new FlareBaseError(400, 'No passkeys registered for this user.', undefined, 'not-found');
      allowCredentials = creds.map((cred) => ({
        id: cred.credentialId,
        transports: cred.transports ? JSON.parse(cred.transports) as TransportFuture[] : undefined,
      }));
    }

    const options = await generateAuthenticationOptions({
      rpID: passkeysConfig.rpID,
      allowCredentials,
      userVerification: 'preferred',
    });

    try {
      await db.storeWebAuthnChallenge({
        challenge: options.challenge,
        kind: 'authentication',
        userId: userId ?? null,
        ttlSeconds: 300,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'WEBAUTHN_CHALLENGE_CAPACITY') {
        throw new FlareBaseError(429, 'Too many active passkey challenges. Try again shortly.', undefined, 'rate-limited');
      }
      throw error;
    }

    return c.json({ options });
  });

  // POST /passkeys/authenticate — public, verify assertion and create session
  const passkeysAuthenticate = createRoute({
    operationId: 'authPasskeysAuthenticate',
    method: 'post',
    path: '/passkeys/authenticate',
    tags: ['client'],
    summary: 'Authenticate with passkey',
    request: {
      body: { content: { 'application/json': { schema: z.object({}).passthrough() } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication failed', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(passkeysAuthenticate, async (c) => {
    const db = getAuthDb(c);
    const passkeysConfig = getPasskeysConfig(c.env);
    if (!passkeysConfig?.enabled) throw new FlareBaseError(400, 'Passkeys are not enabled.', undefined, 'feature-not-enabled');

    const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = await c.req.json<{ response: any }>();
    if (!body.response) throw new FlareBaseError(400, 'Authentication response is required.', undefined, 'invalid-input');

    const credentialId = requireWebAuthnBase64Url(body.response.id, 'Credential ID', 1, 2_048);
    await ensureAuthActionAllowed(c, 'passkeysAuthenticate', { credentialId });

    const ip = getClientIP(c.env, c.req.raw);
    const userAgent = c.req.header('User-Agent') || 'passkey';

    // Find credential in D1 (check existence before challenge validation)
    const credRow = await db.getWebAuthnCredential(credentialId);
    if (!credRow) throw new FlareBaseError(400, 'Unknown credential.', undefined, 'invalid-input');

    // Extract challenge from clientDataJSON
    const clientDataJSON = requireWebAuthnBase64Url(
      body.response.response?.clientDataJSON,
      'clientDataJSON',
      1,
      131_072,
    );

    let parsedChallenge: string;
    try {
      const decoded = atob(clientDataJSON.replace(/-/g, '+').replace(/_/g, '/'));
      const parsed = JSON.parse(decoded);
      parsedChallenge = requireWebAuthnBase64Url(parsed.challenge, 'challenge', 16, 512);
    } catch {
      throw new FlareBaseError(400, 'Invalid clientDataJSON.', undefined, 'invalid-input');
    }

    const userId = credRow.userId as string;
    const challengeRecord = await db.getWebAuthnChallenge(parsedChallenge, 'authentication');
    if (!challengeRecord || (challengeRecord.userId !== null && challengeRecord.userId !== userId)) {
      throw new FlareBaseError(400, 'Challenge expired or not found.', undefined, 'challenge-expired');
    }
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (authView.isUserDisabled(user)) throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');

    // Reconstruct Uint8Array from base64 string
    const pubKeyBinary = Uint8Array.from(atob(credRow.credentialPublicKey as string), (ch) => ch.charCodeAt(0));

    const expectedOrigin = Array.isArray(passkeysConfig.origin) ? passkeysConfig.origin : [passkeysConfig.origin];

    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: parsedChallenge,
        expectedOrigin,
        expectedRPID: passkeysConfig.rpID,
        credential: {
          id: credRow.credentialId as string,
          publicKey: pubKeyBinary,
          counter: credRow.counter as number,
        },
        requireUserVerification: false,
      });
    } catch (error) {
      throw new FlareBaseError(
        401,
        error instanceof Error ? error.message : 'Passkey authentication verification failed.',
        undefined,
        'invalid-credentials',
      );
    }

    if (!verification.verified) {
      throw new FlareBaseError(401, 'Authentication verification failed.', undefined, 'invalid-credentials');
    }

    try {
      await db.completePasskeyAuthentication({
        challenge: parsedChallenge,
        credentialId,
        userId,
        expectedCounter: Number(credRow.counter ?? 0),
        newCounter: verification.authenticationInfo.newCounter,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'PASSKEY_AUTH_STATE_CONFLICT') {
        throw new FlareBaseError(401, 'Passkey assertion was already used or the credential changed.', undefined, 'invalid-credentials');
      }
      throw error;
    }

    // Run beforeSignIn hook
    const sanitizedUser = authView.sanitizeUser(user);
    const hookResult = await executeAuthHook(c.env, requireRequestBackground(c), 'beforeSignIn', sanitizedUser, { blocking: true, ip, userAgent, workerUrl: getWorkerUrl(c.req.url, c.env) });
    if (hookResult?.blocked) {
      throw new FlareBaseError(403, 'Sign-in blocked by hook.', undefined, 'hook-rejected');
    }

    // MFA Check
    const mfaConfig = getMfaConfig(c.env);
    if (mfaConfig?.totp) {
      const factors = await db.listVerifiedMfaFactors(userId);
      if (factors.length > 0) {
        const mfaTicket = await issueMfaTicket(db, userId);
        return c.json({
          mfaRequired: true,
          mfaTicket,
          factors: factors.map((f) => ({ id: f.id, type: f.type })),
        });
      }
    }

    // Create session
    const session = await createSessionAndTokens(c.env, userId, ip, userAgent);

    // Run afterSignIn hook (non-blocking)
    requireRequestBackground(c).waitUntil(
      executeAuthHook(c.env, requireRequestBackground(c), 'afterSignIn', sanitizedUser, { ip, userAgent, workerUrl: getWorkerUrl(c.req.url, c.env) }).catch(() => {}),
    );

    return sessionResponse(c, {
      user: sanitizedUser,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      sessionId: session.sessionId,
    });
  });

  // GET /passkeys — list passkeys for authenticated user
  const passkeysList = createRoute({
    operationId: 'authPasskeysList',
    method: 'get',
    path: '/passkeys',
    tags: ['client'],
    summary: 'List passkeys for authenticated user',
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(passkeysList, async (c) => {
    const userId = requireAuth(c.get('auth'));
    await ensureAuthActionAllowed(c, 'passkeysList', { userId });
    const db = getAuthDb(c);

    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');

    const creds = await db.listWebAuthnCredentials(userId);

    return c.json({
      passkeys: creds.map((cred) => ({
        id: cred.id,
        credentialId: cred.credentialId,
        transports: cred.transports ? JSON.parse(cred.transports) : [],
        createdAt: cred.createdAt,
      })),
    });
  });

  // DELETE /passkeys/:credentialId — delete a passkey for authenticated user
  const passkeysDelete = createRoute({
    operationId: 'authPasskeysDelete',
    method: 'delete',
    path: '/passkeys/{credentialId}',
    tags: ['client'],
    summary: 'Delete a passkey',
    request: {
      params: z.object({ credentialId: z.string() }),
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Cannot delete the last sign-in method', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Authentication required', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Passkey not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  authRoute.openapi(passkeysDelete, async (c) => {
    const userId = requireAuth(c.get('auth'));
    const db = getAuthDb(c);
    let decodedCredentialId: string;
    try {
      decodedCredentialId = decodeURIComponent(c.req.param('credentialId')!);
    } catch {
      throw new FlareBaseError(400, 'Invalid credential ID encoding.', undefined, 'invalid-input');
    }
    const credentialId = requireWebAuthnBase64Url(
      decodedCredentialId,
      'Credential ID',
      1,
      2_048,
    );
    await ensureAuthActionAllowed(c, 'passkeysDelete', { userId, credentialId });

    // Verify credential belongs to user
    const cred = await db.getWebAuthnCredential(credentialId);
    if (!cred || cred.userId !== userId) throw new FlareBaseError(404, 'Passkey not found.', undefined, 'not-found');

    const identityState = await getIdentityState(c.env, db, userId);
    if (identityState.summary.total <= 1) {
      throw new FlareBaseError(400, 'Cannot delete the last sign-in method.', undefined, 'invalid-input');
    }
    try {
      await db.deletePasskeyIdentity(credentialId, userId, {
        independentMethodCount:
          identityState.summary.total
          - identityState.summary.oauthCount
          - identityState.summary.passkeyCount,
        includePasskeys: !!getPasskeysConfig(c.env)?.enabled,
        expectedAuthRevision: Number(identityState.user.authRevision ?? 0),
      });
    } catch (error) {
      if ((error as Error).message === 'LAST_SIGN_IN_METHOD') {
        throw new FlareBaseError(400, 'Cannot delete the last sign-in method.', undefined, 'invalid-input');
      }
      throw error;
    }

    return c.json({ ok: true });
  });

}
