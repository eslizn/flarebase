import type { Env } from '../../types.js';
import { FlareBaseError } from '@flarebase/shared';
import { type OAuthUserInfo, type SupportedProvider } from '../../lib/oauth-providers.js';
import type { UserPublicData } from '../../lib/cloudflare/database/auth-record-types.js';
import * as authView from '../../lib/auth-view.js';
import { generateId } from '../../lib/uuid.js';
import { type AuthDb } from '../../lib/auth-db.js';
import { getMfaConfig, issueMfaTicket } from '../auth/shared.js';
import {
  OAuthLifecycleHooks,
  createOAuthSessionAndTokens,
  getAuthDbFromEnv,
  type OAuthResult,
  type OAuthMfaRequiredResult,
  type OAuthCallbackResult,
  isOAuthMfaRequired,
} from './shared.js';

export type { OAuthResult, OAuthMfaRequiredResult, OAuthCallbackResult };
export { isOAuthMfaRequired };

// ─── Core OAuth callback processing (D1-based,) ───

export async function maybeIssueOAuthMfaChallenge(
  env: Env,
  db: AuthDb,
  userId: string,
): Promise<OAuthMfaRequiredResult | null> {
  const mfaConfig = getMfaConfig(env);
  if (!mfaConfig?.totp) return null;
  const factors = await db.listVerifiedMfaFactors(userId);
  if (factors.length === 0) return null;
  const mfaTicket = await issueMfaTicket(db, userId);
  return {
    mfaRequired: true,
    mfaTicket,
    factors: factors.map((f: Record<string, unknown>) => ({ id: f.id, type: f.type })),
  };
}

export async function syncOAuthPublicProjection(
  db: AuthDb,
  user: Record<string, unknown>,
): Promise<void> {
  await db.upsertUserPublic(
    String(user.id),
    authView.buildPublicUserData(user) as unknown as UserPublicData,
  );
}

export function isOAuthReservationUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message === 'OAUTH_ALREADY_LINKED' || message === 'OAUTH_RESERVATION_CONFLICT';
}

export function isOAuthConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message === 'AUTH_STATE_CONFLICT'
    || message === 'OAUTH_FINALIZATION_CONFLICT'
    || message === 'EMAIL_ALREADY_REGISTERED'
    || isOAuthReservationUnavailable(error);
}

export async function healEmailIndexFromCanonicalUser(
  db: AuthDb,
  email: string,
  existingUserId?: string,
): Promise<{ userId: string; shardId: number } | null> {
  const userId = existingUserId ?? (await db.getCanonicalUserIdByEmail(email))?.id;
  if (!userId) return null;
  const canonicalUser = await db.getUserById(userId);
  if (!canonicalUser) return null;
  if (authView.isUserDisabled(canonicalUser)) {
    throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
  }
  // Never heal unverified OAuth-only rows that intentionally stay out of _email_index.
  if (!Number(canonicalUser.verified) && !canonicalUser.passwordHash) {
    return null;
  }
  try {
    const emailReservationId = await db.registerEmailPending(email, userId);
    await db.confirmEmail(email, userId, emailReservationId);
  } catch (err) {
    if ((err as Error).message !== 'EMAIL_ALREADY_REGISTERED') {
      throw err;
    }
  }
  return { userId, shardId: 0 };
}

export async function processOAuthCallback(
  env: Env,
  providerName: SupportedProvider,
  userInfo: OAuthUserInfo,
  request: Request,
  completionSessionId?: string,
  newUserId?: string,
  lifecycleHooks?: OAuthLifecycleHooks,
): Promise<OAuthCallbackResult> {
  const db = getAuthDbFromEnv(env);
  // Step 1: Check _oauth_index in D1 for existing OAuth account
  const oauthRecord = await db.lookupOAuth(providerName, userInfo.providerUserId);

  // Case A: Existing OAuth account → just sign in
  if (oauthRecord) {
    const { userId } = oauthRecord;
    const user = await db.getUserById(userId);
    if (!user) throw new FlareBaseError(500, 'User not found for OAuth account.', undefined, 'internal-error');
    if (authView.isUserDisabled(user)) {
      throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
    }
    await lifecycleHooks?.beforeSignIn(user);
    await syncOAuthPublicProjection(db, user);
    const mfaChallenge = await maybeIssueOAuthMfaChallenge(env, db, userId);
    if (mfaChallenge) {
      return mfaChallenge;
    }
    const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
      env,
      user,
      request,
      completionSessionId,
    );
    return { user: authView.sanitizeUser(user), accessToken, refreshToken, sessionId, created: false };
  }

  // Step 2: Check _email_index in D1 for auto-linking
  if (userInfo.email) {
    const emailRecord = await db.lookupEmail(userInfo.email);

    if (emailRecord) {
      // Auto-link: email_verified check
      if (userInfo.emailVerified) {
        return autoLinkOAuth(
          env,
          providerName,
          userInfo,
          emailRecord,
          request,
          completionSessionId,
          lifecycleHooks,
        );
      }
      // email_verified = false → create new account (email 미제공 정책 동일 흐름)
      userInfo = { ...userInfo, email: null };
    } else {
      const existingUser = await db.getCanonicalUserIdByEmail(userInfo.email);
      if (existingUser) {
        const healed = userInfo.emailVerified
          ? await healEmailIndexFromCanonicalUser(db, userInfo.email, String(existingUser.id))
          : null;
        if (healed) {
          return autoLinkOAuth(
            env,
            providerName,
            userInfo,
            healed,
            request,
            completionSessionId,
            lifecycleHooks,
          );
        }
        userInfo = { ...userInfo, email: null };
      }
    }
  }

  // Step 3: Create new user via OAuth
  return createOAuthUser(
    env,
    providerName,
    userInfo,
    request,
    completionSessionId,
    newUserId,
    lifecycleHooks,
  );
}

/**
 * Process link/oauth callback — anonymous → OAuth
 *
 * Does NOT apply auto-connect policy.
 * If email exists in _email_index as confirmed → 409 Conflict.
 */
export async function processLinkOAuthCallback(
  env: Env,
  providerName: SupportedProvider,
  userInfo: OAuthUserInfo,
  linkUserId: string,
  request: Request,
  completionSessionId?: string,
): Promise<OAuthResult> {
  const db = getAuthDbFromEnv(env);
  const currentUser = await db.getUserById(linkUserId);
  if (!currentUser) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
  if (authView.isUserDisabled(currentUser)) {
    throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
  }
  const oauthRecord = await db.lookupOAuth(providerName, userInfo.providerUserId);
  if (oauthRecord) {
    if (
      completionSessionId
      && oauthRecord.userId === linkUserId
      && !Number(currentUser.isAnonymous)
    ) {
      await syncOAuthPublicProjection(db, currentUser);
      const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
        env,
        currentUser,
        request,
        completionSessionId,
      );
      return {
        user: authView.sanitizeUser(currentUser),
        accessToken,
        refreshToken,
        sessionId,
        created: false,
      };
    }
    throw new FlareBaseError(409, 'This OAuth account is already linked to another user.', undefined, 'already-exists');
  }
  if (!Number(currentUser.isAnonymous)) {
    throw new FlareBaseError(409, 'The account is no longer anonymous.', undefined, 'auth-state-changed');
  }

  const reservedEmail = userInfo.email && userInfo.emailVerified ? userInfo.email : null;
  if (reservedEmail) {
    const emailRecord = await db.lookupEmail(reservedEmail);
    if (emailRecord) {
      throw new FlareBaseError(409, 'Email is already registered to another account.', undefined, 'email-already-exists');
    }
  }

  let oauthReservationId: string;
  try {
    oauthReservationId = await db.registerOAuthPending(
      providerName,
      userInfo.providerUserId,
      linkUserId,
    );
  } catch (err) {
    if (isOAuthReservationUnavailable(err)) {
      throw new FlareBaseError(409, 'This OAuth account is already linked.', undefined, 'already-exists');
    }
    throw err;
  }

  let emailReservationId: string | null = null;
  if (reservedEmail) {
    try {
      emailReservationId = await db.registerEmailPending(reservedEmail, linkUserId);
    } catch {
      await db.deleteOAuthPending(
        providerName,
        userInfo.providerUserId,
        linkUserId,
        oauthReservationId,
      ).catch(() => {});
      throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
    }
  }

  const updates: Record<string, unknown> = { isAnonymous: 0 };
  if (reservedEmail) updates.email = reservedEmail;
  if (userInfo.displayName) updates.displayName = userInfo.displayName;
  if (userInfo.avatarUrl) updates.avatarUrl = userInfo.avatarUrl;
  if (userInfo.emailVerified) updates.verified = 1;
  try {
    await db.finalizeOAuthIdentity({
      oauthAccount: {
        id: generateId(),
        userId: linkUserId,
        provider: providerName,
        providerUserId: userInfo.providerUserId,
      },
      oauthReservationId,
      ...(reservedEmail && emailReservationId ? {
        emailReservation: {
          email: reservedEmail,
          userId: linkUserId,
          reservationId: emailReservationId,
        },
      } : {}),
      user: {
        mode: 'update',
        userId: linkUserId,
        updates,
        expectedAuthRevision: Number(currentUser.authRevision ?? 0),
      },
      deleteAnonymousIndex: true,
      revokeSessionsOnUpgrade: true,
    });
  } catch (err) {
    await db.deleteOAuthPending(
      providerName,
      userInfo.providerUserId,
      linkUserId,
      oauthReservationId,
    ).catch(() => {});
    if (reservedEmail && emailReservationId) {
      await db.deleteEmailPending(reservedEmail, linkUserId, emailReservationId).catch(() => {});
    }
    if (err instanceof FlareBaseError) throw err;
    if (isOAuthConflictError(err)) {
      throw new FlareBaseError(409, 'Authentication state changed during OAuth flow. Please retry.', undefined, 'auth-state-changed');
    }
    throw new FlareBaseError(500, 'OAuth linking failed. Check worker logs for details.', undefined, 'internal-error');
  }

  const user = await db.getUserById(linkUserId);
  if (!user) throw new FlareBaseError(500, 'User not found after link.', undefined, 'internal-error');
  await syncOAuthPublicProjection(db, user);
  const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
    env,
    user,
    request,
    completionSessionId,
  );

  return { user: authView.sanitizeUser(user), accessToken, refreshToken, sessionId, created: false };
}

/**
 * Process link/oauth callback — authenticated user attaches an additional OAuth identity.
 */
export async function processAttachOAuthCallback(
  env: Env,
  providerName: SupportedProvider,
  userInfo: OAuthUserInfo,
  linkUserId: string,
  request: Request,
  completionSessionId?: string,
): Promise<OAuthResult> {
  const db = getAuthDbFromEnv(env);
  const currentUser = await db.getUserById(linkUserId);
  if (!currentUser) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
  if (authView.isUserDisabled(currentUser)) {
    throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
  }

  const oauthRecord = await db.lookupOAuth(providerName, userInfo.providerUserId);
  if (oauthRecord) {
    if (oauthRecord.userId === linkUserId) {
      if (completionSessionId) {
        await syncOAuthPublicProjection(db, currentUser);
        const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
          env,
          currentUser,
          request,
          completionSessionId,
        );
        return {
          user: authView.sanitizeUser(currentUser),
          accessToken,
          refreshToken,
          sessionId,
          created: false,
        };
      }
      throw new FlareBaseError(409, 'This OAuth account is already linked to your user.', undefined, 'already-exists');
    }
    throw new FlareBaseError(409, 'This OAuth account is already linked to another user.', undefined, 'already-exists');
  }

  let pendingEmail: string | null = null;
  let emailReservationId: string | null = null;
  const updates: Record<string, unknown> = {};
  const currentEmail = typeof currentUser.email === 'string' ? currentUser.email : null;

  if (!currentUser.displayName && userInfo.displayName) {
    updates.displayName = userInfo.displayName;
  }
  if (!currentUser.avatarUrl && userInfo.avatarUrl) {
    updates.avatarUrl = userInfo.avatarUrl;
  }

  if (userInfo.email && userInfo.emailVerified) {
    if (!currentEmail) {
      const emailRecord = await db.lookupEmail(userInfo.email);
      if (emailRecord && emailRecord.userId !== linkUserId) {
        throw new FlareBaseError(409, 'Email is already registered to another account.', undefined, 'email-already-exists');
      }
      if (!emailRecord) {
        pendingEmail = userInfo.email;
      }
      updates.email = userInfo.email;
      updates.verified = 1;
    } else if (currentEmail === userInfo.email && !currentUser.verified) {
      updates.verified = 1;
    }
  }

  let oauthReservationId: string;
  try {
    oauthReservationId = await db.registerOAuthPending(
      providerName,
      userInfo.providerUserId,
      linkUserId,
    );
  } catch (err) {
    if (isOAuthReservationUnavailable(err)) {
      throw new FlareBaseError(409, 'This OAuth account is already linked.', undefined, 'already-exists');
    }
    throw err;
  }

  if (pendingEmail) {
    try {
      emailReservationId = await db.registerEmailPending(pendingEmail, linkUserId);
    } catch (err) {
      await db.deleteOAuthPending(
        providerName,
        userInfo.providerUserId,
        linkUserId,
        oauthReservationId,
      ).catch(() => {});
      if (err instanceof FlareBaseError) throw err;
      throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
    }
  }

  try {
    await db.finalizeOAuthIdentity({
      oauthAccount: {
        id: generateId(),
        userId: linkUserId,
        provider: providerName,
        providerUserId: userInfo.providerUserId,
      },
      oauthReservationId,
      ...(pendingEmail && emailReservationId ? {
        emailReservation: {
          email: pendingEmail,
          userId: linkUserId,
          reservationId: emailReservationId,
        },
      } : {}),
      user: {
        mode: 'update',
        userId: linkUserId,
        updates,
        expectedAuthRevision: Number(currentUser.authRevision ?? 0),
      },
    });
  } catch (err) {
    await db.deleteOAuthPending(
      providerName,
      userInfo.providerUserId,
      linkUserId,
      oauthReservationId,
    ).catch(() => {});
    if (pendingEmail && emailReservationId) {
      await db.deleteEmailPending(pendingEmail, linkUserId, emailReservationId).catch(() => {});
    }
    if (err instanceof FlareBaseError) throw err;
    if (isOAuthConflictError(err)) {
      throw new FlareBaseError(409, 'Authentication state changed during OAuth flow. Please retry.', undefined, 'auth-state-changed');
    }
    throw new FlareBaseError(500, 'OAuth linking failed. Check worker logs for details.', undefined, 'internal-error');
  }

  const user = await db.getUserById(linkUserId);
  if (!user) throw new FlareBaseError(500, 'User not found after link.', undefined, 'internal-error');
  await syncOAuthPublicProjection(db, user);
  const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
    env,
    user,
    request,
    completionSessionId,
  );

  return { user: authView.sanitizeUser(user), accessToken, refreshToken, sessionId, created: false };
}

/**
 * Auto-link: add OAuth to existing email-verified user
 */
export async function autoLinkOAuth(
  env: Env,
  providerName: SupportedProvider,
  userInfo: OAuthUserInfo,
  emailRecord: { userId: string; shardId: number },
  request: Request,
  completionSessionId?: string,
  lifecycleHooks?: OAuthLifecycleHooks,
): Promise<OAuthCallbackResult> {
  const { userId } = emailRecord;
  const db = getAuthDbFromEnv(env);

  // Validate the target before reserving a global identity. Disabled/missing
  // targets must not leave a fresh five-minute pending reservation behind.
  const currentUser = await db.getUserById(userId);
  if (!currentUser) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
  if (authView.isUserDisabled(currentUser)) {
    throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
  }
  if (!Number(currentUser.verified)) {
    throw new FlareBaseError(
      409,
      'An account with this email already exists and has not been verified. Verify your email or sign in with your password to link this provider.',
      undefined,
      'email-unverified',
    );
  }

  let oauthReservationId: string;
  try {
    oauthReservationId = await db.registerOAuthPending(
      providerName,
      userInfo.providerUserId,
      userId,
      lifecycleHooks?.oauthReservationId,
    );
  } catch (err) {
    if (isOAuthReservationUnavailable(err)) {
      throw new FlareBaseError(409, 'This OAuth account is already linked.', undefined, 'already-exists');
    }
    throw err;
  }
  try {
    await lifecycleHooks?.checkpointOAuthReservation(oauthReservationId);
  } catch (err) {
    await db.deleteOAuthPending(
      providerName,
      userInfo.providerUserId,
      userId,
      oauthReservationId,
    ).catch(() => {});
    throw err;
  }

  const updates: Record<string, unknown> = {};
  if (!currentUser.displayName && userInfo.displayName) {
    updates.displayName = userInfo.displayName;
  }
  if (!currentUser.avatarUrl && userInfo.avatarUrl) {
    updates.avatarUrl = userInfo.avatarUrl;
  }
  if (!currentUser.email && userInfo.email) {
    updates.email = userInfo.email;
  }

  try {
    await lifecycleHooks?.beforeSignIn(currentUser);
    const finalization = await db.finalizeOAuthIdentity({
      oauthAccount: {
        id: generateId(),
        userId,
        provider: providerName,
        providerUserId: userInfo.providerUserId,
      },
      oauthReservationId,
      user: {
        mode: 'update',
        userId,
        updates,
        expectedAuthRevision: Number(currentUser.authRevision ?? 0),
      },
    });
    lifecycleHooks?.assertFinalizeOutcome(finalization.created);
  } catch (err) {
    await db.deleteOAuthPending(
      providerName,
      userInfo.providerUserId,
      userId,
      oauthReservationId,
    ).catch(() => {});
    if (err instanceof FlareBaseError) throw err;
    if (isOAuthConflictError(err)) {
      throw new FlareBaseError(409, 'Authentication state changed during OAuth flow. Please retry.', undefined, 'auth-state-changed');
    }
    throw new FlareBaseError(500, 'OAuth auto-link failed. Check worker logs for details.', undefined, 'internal-error');
  }

  // Get user and create session
  const user = await db.getUserById(userId);
  if (!user) throw new FlareBaseError(500, 'User not found.', undefined, 'internal-error');
  await syncOAuthPublicProjection(db, user);
  const mfaChallenge = await maybeIssueOAuthMfaChallenge(env, db, userId);
  if (mfaChallenge) {
    return mfaChallenge;
  }
  const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
    env,
    user,
    request,
    completionSessionId,
  );

  return { user: authView.sanitizeUser(user), accessToken, refreshToken, sessionId, created: false };
}

/**
 * Create new OAuth user
 */
export async function createOAuthUser(
  env: Env,
  providerName: SupportedProvider,
  userInfo: OAuthUserInfo,
  request: Request,
  completionSessionId?: string,
  plannedUserId?: string,
  lifecycleHooks?: OAuthLifecycleHooks,
): Promise<OAuthCallbackResult> {
  const userId = plannedUserId ?? crypto.randomUUID();
  const db = getAuthDbFromEnv(env);
  const reservedEmail = userInfo.email && userInfo.emailVerified ? userInfo.email : null;

  let oauthReservationId: string;
  try {
    oauthReservationId = await db.registerOAuthPending(
      providerName,
      userInfo.providerUserId,
      userId,
      lifecycleHooks?.oauthReservationId,
    );
  } catch (err) {
    if (isOAuthReservationUnavailable(err)) {
      throw new FlareBaseError(409, 'This OAuth account is already linked.', undefined, 'already-exists');
    }
    throw err;
  }
  try {
    await lifecycleHooks?.checkpointOAuthReservation(oauthReservationId);
  } catch (err) {
    await db.deleteOAuthPending(
      providerName,
      userInfo.providerUserId,
      userId,
      oauthReservationId,
    ).catch(() => {});
    throw err;
  }

  let emailReservationId: string | null = null;
  if (reservedEmail) {
    try {
      emailReservationId = await db.registerEmailPending(
        reservedEmail,
        userId,
        lifecycleHooks?.emailReservationId,
      );
    } catch (err) {
      await db.deleteOAuthPending(
        providerName,
        userInfo.providerUserId,
        userId,
        oauthReservationId,
      ).catch(() => {});
      const message = err instanceof Error ? err.message : String(err);
      if (message === 'EMAIL_ALREADY_REGISTERED' || message === 'EMAIL_RESERVATION_CONFLICT') {
        throw new FlareBaseError(409, 'Email is already registered.', undefined, 'email-already-exists');
      }
      throw err;
    }
    try {
      await lifecycleHooks?.checkpointEmailReservation(emailReservationId);
    } catch (err) {
      await db.deleteEmailPending(reservedEmail, userId, emailReservationId).catch(() => {});
      await db.deleteOAuthPending(
        providerName,
        userInfo.providerUserId,
        userId,
        oauthReservationId,
      ).catch(() => {});
      throw err;
    }
  }

  try {
    await lifecycleHooks?.beforeSignUp(userId, providerName, userInfo);
    const finalization = await db.finalizeOAuthIdentity({
      oauthAccount: {
        id: generateId(),
        userId,
        provider: providerName,
        providerUserId: userInfo.providerUserId,
      },
      oauthReservationId,
      ...(reservedEmail && emailReservationId ? {
        emailReservation: {
          email: reservedEmail,
          userId,
          reservationId: emailReservationId,
        },
      } : {}),
      user: {
        mode: 'create',
        input: {
          userId,
          email: reservedEmail,
          passwordHash: '',
          displayName: userInfo.displayName,
          avatarUrl: userInfo.avatarUrl,
          verified: Boolean(userInfo.emailVerified),
          role: 'user',
        },
      },
    });
    lifecycleHooks?.assertFinalizeOutcome(finalization.created);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db.deleteOAuthPending(
      providerName,
      userInfo.providerUserId,
      userId,
      oauthReservationId,
    ).catch(() => {});
    if (reservedEmail && emailReservationId) {
      await db.deleteEmailPending(reservedEmail, userId, emailReservationId).catch(() => {});
    }
    if (reservedEmail && userInfo.emailVerified && /_users\.email|idx_users_email|unique/i.test(message)) {
      const healed = await healEmailIndexFromCanonicalUser(db, reservedEmail);
      if (healed) {
        return autoLinkOAuth(env, providerName, userInfo, healed, request, completionSessionId, lifecycleHooks);
      }
      throw new FlareBaseError(409, 'Authentication state changed during OAuth flow. Please retry.', undefined, 'auth-state-changed');
    }
    if (err instanceof FlareBaseError) throw err;
    if (isOAuthConflictError(err)) {
      throw new FlareBaseError(409, 'Authentication state changed during OAuth flow. Please retry.', undefined, 'auth-state-changed');
    }
    throw new FlareBaseError(500, 'OAuth user creation failed. Check worker logs for details.', undefined, 'internal-error');
  }

  const user = await db.getUserById(userId);
  if (!user) throw new FlareBaseError(500, 'User not found after OAuth creation.', undefined, 'internal-error');
  await syncOAuthPublicProjection(db, user);
  const { accessToken, refreshToken, sessionId } = await createOAuthSessionAndTokens(
    env,
    user,
    request,
    completionSessionId,
  );

  return { user: authView.sanitizeUser(user), accessToken, refreshToken, sessionId, created: true };
}

