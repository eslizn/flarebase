import type { WorkerBackground } from '../cloudflare/runtime-types.js';
import { FlareBaseError, type AdminAuthContext, type UpsertExternalIdentityInput } from '@flarebase/shared';
import { type AuthDb } from '../auth-db.js';
import {
  getUserByExternalIdentity as lookupUserByExternalIdentity,
  upsertExternalIdentity as upsertUserExternalIdentity,
} from '../auth-external-identity.js';
import { createSessionAndTokens } from '../auth-session-issuer.js';
import {
  exchangeWeChatMiniProgramCode as exchangeWeChatCode,
  resolveWeChatMiniProgramConfig,
} from '../wechat-miniprogram.js';
import { parsePagination } from '../pagination.js';
import type { Env } from '../../types.js';
import type { WorkerKv } from '../cloudflare/binding-types.js';
import {
  createManagedAdminUser,
  deleteManagedAdminUser,
  normalizeAdminUserUpdates,
  updateManagedAdminUser,
} from '../admin-user-management.js';
import { hashPassword } from '../password.js';
import { generateId } from '../uuid.js';
import * as authView from '../auth-view.js';

// ─── AdminAuth Context Builder ───

interface AdminAuthOptions {
  resolveAuthRecords?: () => AuthDb | undefined;
  serviceKey?: string;
  /** Worker origin URL — enables createUser via HTTP relay. */
  workerUrl?: string;
  /** KV namespace — used for public profile caches. */
  internalKv?: WorkerKv;
  /** Worker env — enables session issuance via createSession(). */
  env?: Env;
  /** Optional Worker background execution context for async cache sync. */
  executionCtx?: WorkerBackground;
}

/**
 * Build admin auth context for App Functions.
 * Local auth uses the records port. List/create may relay over the Worker
 * when a URL and Service Key are explicitly available.
 */
export function buildAdminAuthContext(options: AdminAuthOptions): AdminAuthContext {
  const { resolveAuthRecords, serviceKey, workerUrl, internalKv, env, executionCtx } = options;

  /** Ensure DB is available, or throw a clear error. */
  const requireAuthDb = (op: string): AuthDb => {
    const authRecords = resolveAuthRecords?.();
    if (!authRecords) {
      throw new Error(
        `admin.auth.${op}() requires DB D1. ` +
          'Not available in this context — use the Admin API or SDK.',
      );
    }
    return authRecords;
  };

  return {
    async getUser(userId: string): Promise<Record<string, unknown>> {
      const db = requireAuthDb('getUser');
      const user = await db.getUserById(userId);
      if (!user) throw new Error(`User not found: ${userId}`);
      return authView.sanitizeUser(user, { includeAppMetadata: true });
    },

    async listUsers(opts?: {
      limit?: number;
      cursor?: string;
    }): Promise<{ users: Record<string, unknown>[]; cursor?: string }> {
      const authRecords = resolveAuthRecords?.();
      if (authRecords) {
        // First-boot safety: like createUser below, a fresh deployment may
        // call admin.auth.listUsers() before any auth route has initialized
        // the schema (e.g. a bootstrap function probing for existing users).
        await authRecords.ensureAuthSchema();
        const { limit, offset } = parsePagination(opts?.limit?.toString(), opts?.cursor);
        const result = await authRecords.listUsers(limit, offset);
        const nextOffset = offset + limit;
        return {
          users: result.users.map((u) => authView.sanitizeUser(u, { includeAppMetadata: true })),
          cursor: nextOffset < result.total ? String(nextOffset) : undefined,
        };
      }
      if (workerUrl && serviceKey) {
        // HTTP relay fallback: GET /api/auth/admin/users → Worker → D1
        const params = new URLSearchParams();
        if (opts?.limit) params.set('limit', String(opts.limit));
        if (opts?.cursor) params.set('cursor', opts.cursor);
        const qs = params.toString();
        const res = await fetch(`${workerUrl}/api/auth/admin/users${qs ? `?${qs}` : ''}`, {
          method: 'GET',
          headers: { 'X-FlareBase-Service-Key': serviceKey },
        });
        if (!res.ok) throw new Error(`admin.auth.listUsers() relay failed: ${res.status}`);
        return res.json() as Promise<{ users: Record<string, unknown>[]; cursor?: string }>;
      }
      throw new Error(
        'admin.auth.listUsers() is not available in this context (requires D1 or workerUrl). ' +
          'Pass workerUrl to buildFunctionContext(), or use the external SDK.',
      );
    },

    async createUser(data: {
      email: string;
      password: string;
      displayName?: string;
      role?: string;
    }): Promise<Record<string, unknown>> {
      // Trusted local auth does not need an HTTP credential.
      const authRecords = resolveAuthRecords?.();
      if (authRecords) {
        // Input validation (mirrors routes/admin-auth.ts guards)
        if (!data.email || typeof data.email !== 'string')
          throw new Error('Email and password are required.');
        if (!data.password || typeof data.password !== 'string')
          throw new Error('Email and password are required.');
        const email = data.email.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new Error('Invalid email format.');
        }
        if (data.password.length < 8) throw new Error('Password must be at least 8 characters.');
        if (data.password.length > 256) throw new Error('Password must not exceed 256 characters.');
        if (data.displayName && data.displayName.length > 200) {
          throw new Error('Display name must not exceed 200 characters.');
        }
        // Role validation (mirrors normalizeOptionalRole in routes/admin-auth.ts)
        let role = 'user';
        if (data.role !== undefined) {
          if (typeof data.role !== 'string') throw new Error('Role must be a non-empty string.');
          const trimmed = data.role.trim();
          if (!trimmed) throw new Error('Role must be a non-empty string.');
          if (trimmed.length > 100) throw new Error('Role must not exceed 100 characters.');
          role = trimmed;
        }

        // Ensure auth tables exist (critical for fresh databases)
        await authRecords.ensureAuthSchema();
        const user = await createManagedAdminUser(
          authRecords,
          {
            userId: generateId(),
            email,
            passwordHash: await hashPassword(data.password),
            displayName: data.displayName,
            role,
            verified: true,
          },
          { kv: internalKv },
        );
        return authView.sanitizeUser(user, { includeAppMetadata: true });
      }
      if (workerUrl && serviceKey) {
        // HTTP relay fallback: POST /api/auth/admin/users → Worker → D1
        const res = await fetch(`${workerUrl}/api/auth/admin/users`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-FlareBase-Service-Key': serviceKey,
          },
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({ message: 'createUser failed' }))) as {
            message: string;
          };
          throw new Error(err.message);
        }
        const result = (await res.json()) as { user: Record<string, unknown> };
        return result.user;
      }
      throw new Error(
        'admin.auth.createUser() is not available in this context (requires D1 or workerUrl). ' +
          'Pass workerUrl to buildFunctionContext(), or use the external SDK.',
      );
    },

    async updateUser(
      userId: string,
      data: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const db = requireAuthDb('updateUser');
      const updates = await normalizeAdminUserUpdates(data);
      const user = await updateManagedAdminUser(db, userId, updates as Record<string, unknown>, {
        kv: internalKv,
      });
      if (!user) throw new Error(`admin.auth.updateUser failed: user not found`);
      return authView.sanitizeUser(user, { includeAppMetadata: true });
    },

    async deleteUser(userId: string): Promise<void> {
      const db = requireAuthDb('deleteUser');
      const deleted = await deleteManagedAdminUser(db, userId, {
        kv: internalKv,
      });
      if (!deleted) {
        throw new Error(`admin.auth.deleteUser failed: user not found`);
      }
    },

    async setCustomClaims(userId: string, claims: Record<string, unknown>): Promise<void> {
      const db = requireAuthDb('setCustomClaims');
      await db.updateUser(userId, {
        customClaims: JSON.stringify(claims),
      });
    },

    async revokeAllSessions(userId: string): Promise<void> {
      const db = requireAuthDb('revokeAllSessions');
      await db.deleteAllUserSessions(userId);
    },

    async getUserByExternalIdentity(
      provider: string,
      providerUserId: string,
    ): Promise<Record<string, unknown> | null> {
      const db = requireAuthDb('getUserByExternalIdentity');
      return lookupUserByExternalIdentity(db, provider, providerUserId);
    },

    async upsertExternalIdentity(input: UpsertExternalIdentityInput): Promise<{
      user: Record<string, unknown>;
      created: boolean;
    }> {
      const db = requireAuthDb('upsertExternalIdentity');
      return upsertUserExternalIdentity(db, input, { kv: internalKv, executionCtx });
    },

    async createSession(
      userId: string,
      sessionOptions?: {
        ip?: string;
        userAgent?: string;
        customClaims?: Record<string, unknown>;
      },
    ): Promise<{
      user: Record<string, unknown>;
      accessToken: string;
      refreshToken: string;
      sessionId: string;
    }> {
      const db = requireAuthDb('createSession');
      if (!env) {
        throw new FlareBaseError(
          500,
          'admin.auth.createSession() requires the Worker env with DB and JWT_USER_SECRET.',
          undefined,
          'internal-error',
        );
      }
      await db.ensureAuthSchema();
      const user = await db.getUserById(userId);
      if (!user) {
        throw new FlareBaseError(404, `User not found: ${userId}`, undefined, 'user-not-found');
      }
      if (Number(user.disabled) === 1) {
        throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
      }
      const tokens = await createSessionAndTokens(
        env,
        userId,
        sessionOptions?.ip ?? '',
        sessionOptions?.userAgent ?? '',
        { customClaims: sessionOptions?.customClaims },
      );
      const freshUser = (await db.getUserById(userId)) ?? user;
      return {
        user: authView.sanitizeUser(freshUser, { includeAppMetadata: true }),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        sessionId: tokens.sessionId,
      };
    },

    async exchangeWeChatMiniProgramCode(code: string): Promise<{
      openid: string;
      unionid?: string;
    }> {
      const creds = resolveWeChatMiniProgramConfig(env);
      if (!creds) {
        throw new FlareBaseError(
          400,
          'WeChat Mini Program is not configured in Auth Settings.',
          undefined,
          'provider-not-configured',
        );
      }
      return exchangeWeChatCode(code, creds);
    },
  };
}
