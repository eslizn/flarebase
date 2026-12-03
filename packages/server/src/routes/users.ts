import { getInternalKvPort } from '../lib/request-ports.js';
import type { RuntimeBackground } from '@flarebase/ports';
import type { Env } from '../types.js';
import { resolveAuthDb, type AuthDb } from '../lib/auth-db-adapter.js';
import { getPublicProfileWithCache as getCachedPublicProfile } from '../lib/public-user-profile.js';

function getAuthDbFromEnv(env: unknown): AuthDb {
  return resolveAuthDb(env as Record<string, unknown>);
}

export async function getPublicProfileWithCache(
  userId: string,
  env: Env,
  executionCtx: RuntimeBackground,
): Promise<Record<string, unknown> | null> {
  const authDb = getAuthDbFromEnv(env as unknown as Record<string, unknown>);
  await authDb.ensureAuthSchema();
  return getCachedPublicProfile(authDb, userId, {
    executionCtx,
    kv: getInternalKvPort(env),
  });
}
