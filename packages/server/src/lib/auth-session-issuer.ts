import { FlareBaseError } from '@flarebase/shared';
import type { Env } from '../types.js';
import { resolveAuthDb, type AuthDb } from './auth-db.js';
import { parseConfig } from './runtime-config.js';
import { signAccessToken, signRefreshToken, parseDuration } from './jwt.js';
import { generateId } from './uuid.js';
import * as authView from './auth-view.js';

function envAuthDb(env: Env): AuthDb {
  return resolveAuthDb(env as unknown as Record<string, unknown>);
}

export function getUserSecret(env: Env): string {
  if (!env.JWT_USER_SECRET) {
    throw new FlareBaseError(
      500,
      'JWT_USER_SECRET is not configured. Set it in your environment variables to enable authentication.',
      undefined,
      'internal-error',
    );
  }
  return env.JWT_USER_SECRET;
}

export function getAccessTokenTTL(env: Env): string {
  const config = parseConfig(env);
  return config?.auth?.session?.accessTokenTTL ?? '15m';
}

export function getRefreshTokenTTL(env: Env): string {
  const config = parseConfig(env);
  return config?.auth?.session?.refreshTokenTTL ?? '28d';
}

export function getMaxActiveSessions(env: Env): number {
  const config = parseConfig(env);
  return config?.auth?.session?.maxActiveSessions ?? 0;
}

/**
 * Generate access token from user record, merging DB customClaims and optional claim overrides.
 */
export async function generateAccessToken(
  env: Env,
  user: Record<string, unknown>,
  hookClaimsOverride?: Record<string, unknown>,
  sessionId?: string,
): Promise<string> {
  const dbClaims = user.customClaims
    ? (typeof user.customClaims === 'string'
      ? JSON.parse(user.customClaims as string)
      : user.customClaims)
    : undefined;

  let finalClaims = dbClaims;
  if (hookClaimsOverride) {
    finalClaims = { ...(dbClaims || {}), ...hookClaimsOverride };
    const SYSTEM_CLAIMS = ['sub', 'iss', 'exp', 'iat', 'isAnonymous', 'displayName', 'sid'];
    for (const key of SYSTEM_CLAIMS) {
      if (key in finalClaims) delete finalClaims[key];
    }
  }

  return signAccessToken(
    {
      sub: user.id as string,
      sid: sessionId,
      email: (user.email as string | null) ?? null,
      displayName: (user.displayName as string | null) ?? undefined,
      role: user.role as string,
      isAnonymous: (typeof user.isAnonymous === 'number')
        ? user.isAnonymous === 1
        : !!user.isAnonymous,
      custom: finalClaims,
    },
    getUserSecret(env),
    getAccessTokenTTL(env),
  );
}

/**
 * Create a session with eviction and token generation — D1-based.
 */
export async function createSessionAndTokens(
  env: Env,
  userId: string,
  ip: string,
  userAgent: string,
  options: {
    sessionId?: string;
    reuseExisting?: boolean;
    customClaims?: Record<string, unknown>;
  } = {},
): Promise<{ accessToken: string; refreshToken: string; sessionId: string }> {
  const db = envAuthDb(env);
  const user = await db.getUserById(userId);
  if (!user) {
    throw new FlareBaseError(
      500,
      'Internal error: user record was not found immediately after creation.',
      undefined,
      'internal-error',
    );
  }
  if (authView.isUserDisabled(user)) {
    throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
  }

  const maxSessions = getMaxActiveSessions(env);
  const sessionId = options.sessionId ?? generateId();

  const reuseExistingSession = async (): Promise<{
    accessToken: string;
    refreshToken: string;
    sessionId: string;
  } | null> => {
    const existing = await db.findSessionRecord(sessionId);
    if (!existing) return null;
    if (existing.userId !== userId) {
      throw new FlareBaseError(
        409,
        'OAuth completion session ownership changed.',
        undefined,
        'auth-state-changed',
      );
    }
    const existingRefreshToken = typeof existing.refreshToken === 'string'
      ? existing.refreshToken
      : '';
    const existingExpiresAt = new Date(String(existing.expiresAt ?? '')).getTime();
    if (!existingRefreshToken || !Number.isFinite(existingExpiresAt) || existingExpiresAt <= Date.now()) {
      await db.deleteSessionForUser(sessionId, userId);
      return null;
    }
    const existingAccessToken = await generateAccessToken(env, user, options.customClaims, sessionId);
    return { accessToken: existingAccessToken, refreshToken: existingRefreshToken, sessionId };
  };

  if (options.reuseExisting && options.sessionId) {
    const existing = await reuseExistingSession();
    if (existing) return existing;
  }

  const accessToken = await generateAccessToken(env, user, options.customClaims, sessionId);
  const refreshToken = await signRefreshToken(
    { sub: userId, type: 'refresh', jti: sessionId },
    getUserSecret(env),
    getRefreshTokenTTL(env),
  );
  const now = new Date().toISOString();
  const refreshTTLSeconds = parseDuration(getRefreshTokenTTL(env));
  const expiresAt = new Date(Date.now() + refreshTTLSeconds * 1000).toISOString();

  const metadata = JSON.stringify({ ip, userAgent, lastActiveAt: now });

  try {
    await db.createSession({
      id: sessionId,
      userId,
      refreshToken,
      expiresAt,
      metadata,
    }, maxSessions);
  } catch (error) {
    if (options.reuseExisting && options.sessionId) {
      const winner = await reuseExistingSession();
      if (winner) return winner;
    }
    throw error;
  }

  // Update lastSignedInAt on the user record
  try {
    await db.recordLastSignedIn(userId, now);
  } catch {
    // Non-critical: don't block sign-in if this column doesn't exist yet
  }

  return { accessToken, refreshToken, sessionId };
}
