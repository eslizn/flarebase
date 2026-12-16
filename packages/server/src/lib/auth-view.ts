// ─── H. Sanitization ───

/**
 * Remove sensitive fields from user record for client response.
 * - Strips passwordHash
 * - Strips appMetadata (unless includeAppMetadata is true)
 * - Parses JSON TEXT fields (customClaims, metadata, appMetadata)
 * - Converts INTEGER booleans (0/1) to true/false
 */
export function sanitizeUser(
  user: Record<string, unknown>,
  opts?: { includeAppMetadata?: boolean },
): Record<string, unknown> {
  const {
    passwordHash: _passwordHash,
    appMetadata: rawAppMetadata,
    authRevision: _authRevision,
    authMutationId: _authMutationId,
    ...safe
  } = user;

  // Parse customClaims JSON
  if (safe.customClaims && typeof safe.customClaims === 'string') {
    try {
      safe.customClaims = JSON.parse(safe.customClaims as string);
    } catch {
      safe.customClaims = null;
    }
  }

  // Parse metadata JSON
  if (safe.metadata && typeof safe.metadata === 'string') {
    try {
      safe.metadata = JSON.parse(safe.metadata as string);
    } catch {
      safe.metadata = null;
    }
  }

  // Include appMetadata only for admin requests
  if (opts?.includeAppMetadata && rawAppMetadata) {
    try {
      safe.appMetadata = typeof rawAppMetadata === 'string'
        ? JSON.parse(rawAppMetadata as string)
        : rawAppMetadata;
    } catch {
      safe.appMetadata = null;
    }
  }

  // Convert isAnonymous from INTEGER (0/1) to boolean
  if (typeof safe.isAnonymous === 'number') {
    safe.isAnonymous = safe.isAnonymous === 1;
  }

  // Convert verified from INTEGER (0/1) to boolean
  if (typeof safe.verified === 'number') {
    safe.verified = safe.verified === 1;
  }

  // Convert phoneVerified from INTEGER (0/1) to boolean
  if (typeof safe.phoneVerified === 'number') {
    safe.phoneVerified = safe.phoneVerified === 1;
  }

  // Convert disabled from INTEGER (0/1) to boolean
  if (typeof safe.disabled === 'number') {
    safe.disabled = safe.disabled === 1;
  }

  return safe;
}

/**
 * Build public user data for _users_public sync.
 * Only exposes email if emailVisibility is 'public'.
 */
export function buildPublicUserData(user: Record<string, unknown>): Record<string, unknown> {
  const data: Record<string, unknown> = {
    displayName: user.displayName ?? null,
    avatarUrl: user.avatarUrl ?? null,
    role: user.role ?? 'user',
    isAnonymous: user.isAnonymous ?? 0,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };

  // Email only if emailVisibility is 'public'
  if (user.emailVisibility === 'public' && user.email) {
    data.email = user.email;
  } else {
    data.email = null;
  }

  return data;
}

export function isUserDisabled(user: Record<string, unknown> | null | undefined): boolean {
  if (!user) return false;
  if (Number(user.disabled) === 1 || user.disabled === true) return true;
  return typeof user.status === 'string' && user.status !== 'active';
}
