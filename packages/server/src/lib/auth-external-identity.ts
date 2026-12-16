import { FlareBaseError, type UpsertExternalIdentityInput } from '@flarebase/shared';
import type { AuthDb } from './auth-db.js';
import type { UpdateUserInput } from './cloudflare/database/auth-record-types.js';
import type { WorkerKv } from './cloudflare/binding-types.js';
import type { WorkerBackground } from './cloudflare/runtime-types.js';
import * as authView from './auth-view.js';
import { syncPublicUserProjection } from './public-user-profile.js';
import { generateId } from './uuid.js';

export interface ExternalIdentitySyncOptions {
  kv?: WorkerKv;
  executionCtx?: WorkerBackground;
  mergeCustomClaims?: boolean;
}

const RESERVATION_CONTENTION_RETRIES = 6;
const RESERVATION_RETRY_BASE_DELAY_MS = 15;

function normalizeRequiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new FlareBaseError(400, `${field} must be a non-empty string.`, undefined, 'invalid-input');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new FlareBaseError(
      400,
      `${field} must be between 1 and ${maxLength} characters.`,
      undefined,
      'invalid-input',
    );
  }
  return trimmed;
}

function validatePlainObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FlareBaseError(400, `${field} must be a plain object.`, undefined, 'invalid-input');
  }
  return value as Record<string, unknown>;
}

function normalizeInput(input: UpsertExternalIdentityInput): {
  provider: string;
  providerUserId: string;
  userId?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  role?: string;
  locale?: string;
  customClaims?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  appMetadata?: Record<string, unknown>;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FlareBaseError(400, 'External identity input must be an object.', undefined, 'invalid-input');
  }

  const provider = normalizeRequiredString(input.provider, 'provider', 64);
  const providerUserId = normalizeRequiredString(input.providerUserId, 'providerUserId', 255);
  const userId = input.userId !== undefined
    ? normalizeRequiredString(input.userId, 'userId', 128)
    : undefined;

  let displayName: string | null | undefined;
  if (input.displayName !== undefined) {
    if (input.displayName === null) {
      displayName = null;
    } else if (typeof input.displayName === 'string' && input.displayName.length <= 200) {
      displayName = input.displayName;
    } else {
      throw new FlareBaseError(
        400,
        'displayName must be null or a string of at most 200 characters.',
        undefined,
        'invalid-input',
      );
    }
  }

  let avatarUrl: string | null | undefined;
  if (input.avatarUrl !== undefined) {
    if (input.avatarUrl === null) {
      avatarUrl = null;
    } else if (typeof input.avatarUrl === 'string' && input.avatarUrl.length <= 2048) {
      avatarUrl = input.avatarUrl;
    } else {
      throw new FlareBaseError(
        400,
        'avatarUrl must be null or a string of at most 2048 characters.',
        undefined,
        'invalid-input',
      );
    }
  }

  const role = input.role !== undefined ? normalizeRequiredString(input.role, 'role', 100) : undefined;
  const locale = input.locale !== undefined ? normalizeRequiredString(input.locale, 'locale', 32) : undefined;
  const customClaims = input.customClaims !== undefined
    ? validatePlainObject(input.customClaims, 'customClaims')
    : undefined;
  const metadata = input.metadata !== undefined
    ? validatePlainObject(input.metadata, 'metadata')
    : undefined;
  const appMetadata = input.appMetadata !== undefined
    ? validatePlainObject(input.appMetadata, 'appMetadata')
    : undefined;

  return {
    provider,
    providerUserId,
    userId,
    displayName,
    avatarUrl,
    role,
    locale,
    customClaims,
    metadata,
    appMetadata,
  };
}

function buildUserUpdateFields(input: ReturnType<typeof normalizeInput>): UpdateUserInput {
  const updates: UpdateUserInput = {};
  if (input.displayName !== undefined) updates.displayName = input.displayName;
  if (input.avatarUrl !== undefined) updates.avatarUrl = input.avatarUrl;
  if (input.role !== undefined) updates.role = input.role;
  if (input.locale !== undefined) updates.locale = input.locale;
  if (input.customClaims !== undefined) updates.customClaims = input.customClaims;
  if (input.metadata !== undefined) updates.metadata = input.metadata;
  if (input.appMetadata !== undefined) updates.appMetadata = input.appMetadata;
  return updates;
}

async function syncUserPublicRecord(
  db: AuthDb,
  user: Record<string, unknown>,
  options?: ExternalIdentitySyncOptions,
): Promise<void> {
  const now = new Date().toISOString();
  await syncPublicUserProjection(
    db,
    String(user.id),
    {
      email: (user.email as string | null) ?? null,
      displayName: (user.displayName as string | null) ?? null,
      avatarUrl: (user.avatarUrl as string | null) ?? null,
      role: typeof user.role === 'string' ? user.role : 'user',
      isAnonymous: Number(user.isAnonymous) === 1 ? 1 : 0,
      createdAt: typeof user.createdAt === 'string' ? user.createdAt : now,
      updatedAt: typeof user.updatedAt === 'string' ? user.updatedAt : now,
    },
    {
      kv: options?.kv,
      executionCtx: options?.executionCtx,
    },
  );
}

async function applyUpdatesToExistingUser(
  db: AuthDb,
  user: Record<string, unknown>,
  normalized: ReturnType<typeof normalizeInput>,
  options?: ExternalIdentitySyncOptions,
): Promise<Record<string, unknown>> {
  const updates = buildUserUpdateFields(normalized);
  if (options?.mergeCustomClaims && normalized.customClaims !== undefined) {
    let existingClaims: Record<string, unknown> = {};
    if (typeof user.customClaims === 'string' && user.customClaims) {
      try {
        const parsed = JSON.parse(user.customClaims) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existingClaims = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed persisted claims and write fresh object.
      }
    } else if (user.customClaims && typeof user.customClaims === 'object' && !Array.isArray(user.customClaims)) {
      existingClaims = user.customClaims as Record<string, unknown>;
    }
    updates.customClaims = { ...existingClaims, ...normalized.customClaims };
  }
  if (Object.keys(updates).length === 0) {
    return user;
  }

  const updated = await db.updateUser(String(user.id), updates);
  const resolved = updated ?? user;
  if (
    normalized.displayName !== undefined
    || normalized.avatarUrl !== undefined
    || normalized.role !== undefined
  ) {
    await syncUserPublicRecord(db, resolved, options);
  }
  return resolved;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function getUserByExternalIdentity(
  db: AuthDb,
  provider: string,
  providerUserId: string,
): Promise<Record<string, unknown> | null> {
  const normalizedProvider = normalizeRequiredString(provider, 'provider', 64);
  const normalizedProviderUserId = normalizeRequiredString(providerUserId, 'providerUserId', 255);

  await db.ensureAuthSchema();
  const account = await db.getOAuthAccount(normalizedProvider, normalizedProviderUserId);
  if (!account || typeof account.userId !== 'string') {
    return null;
  }

  const user = await db.getUserById(account.userId);
  if (!user) {
    return null;
  }
  return authView.sanitizeUser(user, { includeAppMetadata: true });
}

export async function upsertExternalIdentity(
  db: AuthDb,
  input: UpsertExternalIdentityInput,
  options?: ExternalIdentitySyncOptions,
): Promise<{ user: Record<string, unknown>; created: boolean }> {
  const normalized = normalizeInput(input);
  const { provider, providerUserId } = normalized;

  await db.ensureAuthSchema();

  const findExistingAndApply = async (): Promise<{
    user: Record<string, unknown>;
    created: false;
  } | null> => {
    const existingAccount = await db.getOAuthAccount(provider, providerUserId);
    if (!existingAccount || typeof existingAccount.userId !== 'string') {
      return null;
    }
    const existingUser = await db.getUserById(existingAccount.userId);
    if (!existingUser) {
      return null;
    }
    const updated = await applyUpdatesToExistingUser(db, existingUser, normalized, options);
    return {
      user: authView.sanitizeUser(updated, { includeAppMetadata: true }),
      created: false,
    };
  };

  // Fast path: identity already linked
  const existing = await findExistingAndApply();
  if (existing) {
    return existing;
  }

  const targetUserId = normalized.userId ?? generateId();

  // Check if explicit custom userId already belongs to another account
  if (normalized.userId) {
    const occupied = await db.getUserById(targetUserId);
    if (occupied) {
      const linked = await findExistingAndApply();
      if (linked) return linked;
      throw new FlareBaseError(
        409,
        `User ID '${targetUserId}' is already in use by another account.`,
        undefined,
        'user-id-conflict',
      );
    }
  }

  // Acquire exclusive pending reservation for (provider, providerUserId)
  let reservationId: string | null = null;
  for (let attempt = 0; attempt <= RESERVATION_CONTENTION_RETRIES; attempt += 1) {
    try {
      reservationId = await db.registerOAuthPending(provider, providerUserId, targetUserId);
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'OAUTH_ALREADY_LINKED') {
        const linked = await findExistingAndApply();
        if (linked) return linked;
      }
      if (message === 'OAUTH_RESERVATION_CONFLICT' && attempt < RESERVATION_CONTENTION_RETRIES) {
        const linked = await findExistingAndApply();
        if (linked) return linked;
        await sleep(RESERVATION_RETRY_BASE_DELAY_MS * (attempt + 1));
        continue;
      }
      if (message === 'OAUTH_RESERVATION_CONFLICT') {
        throw new FlareBaseError(
          409,
          `External identity '${provider}:${providerUserId}' is currently being provisioned.`,
          undefined,
          'auth-state-conflict',
        );
      }
      throw error;
    }
  }

  if (!reservationId) {
    const linked = await findExistingAndApply();
    if (linked) return linked;
    throw new FlareBaseError(
      409,
      `External identity '${provider}:${providerUserId}' could not be reserved.`,
      undefined,
      'auth-state-conflict',
    );
  }

  try {
    await db.finalizeOAuthIdentity({
      oauthAccount: {
        id: generateId(),
        userId: targetUserId,
        provider,
        providerUserId,
      },
      oauthReservationId: reservationId,
      user: {
        mode: 'create',
        input: {
          userId: targetUserId,
          email: null,
          passwordHash: null,
          displayName: normalized.displayName ?? null,
          avatarUrl: normalized.avatarUrl ?? null,
          role: normalized.role ?? 'user',
          verified: true,
          locale: normalized.locale ?? 'en',
          customClaims: normalized.customClaims ?? null,
          metadata: normalized.metadata ?? null,
          appMetadata: normalized.appMetadata ?? null,
        },
      },
    });
  } catch (error) {
    await db.deleteOAuthPending(provider, providerUserId, targetUserId, reservationId).catch(() => {});

    // A racing request for the exact same (provider, providerUserId) may have won.
    const winner = await findExistingAndApply();
    if (winner) {
      return winner;
    }

    if (normalized.userId) {
      const occupied = await db.getUserById(targetUserId);
      if (occupied) {
        throw new FlareBaseError(
          409,
          `User ID '${targetUserId}' is already in use by another account.`,
          undefined,
          'user-id-conflict',
        );
      }
    }

    throw error;
  }

  const createdUser = await db.getUserById(targetUserId);
  if (!createdUser) {
    throw new FlareBaseError(
      500,
      'Internal error: external identity user record was not found after creation.',
      undefined,
      'internal-error',
    );
  }

  await syncUserPublicRecord(db, createdUser, options);

  return {
    user: authView.sanitizeUser(createdUser, { includeAppMetadata: true }),
    created: true,
  };
}
