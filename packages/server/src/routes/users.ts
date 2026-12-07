import { getInternalKv } from '../lib/worker-bindings.js';
import type { WorkerBackground } from '../lib/cloudflare/runtime-types.js';
import type { Env } from '../types.js';
import { resolveAuthDb, type AuthDb } from '../lib/auth-db.js';
import { getPublicProfileWithCache as getCachedPublicProfile } from '../lib/public-user-profile.js';

function getAuthDbFromEnv(env: unknown): AuthDb {
  return resolveAuthDb(env as Record<string, unknown>);
}

export async function getPublicProfileWithCache(
  userId: string,
  env: Env,
  executionCtx: WorkerBackground,
): Promise<Record<string, unknown> | null> {
  const authDb = getAuthDbFromEnv(env as unknown as Record<string, unknown>);
  await authDb.ensureAuthSchema();
  return getCachedPublicProfile(authDb, userId, {
    executionCtx,
    kv: getInternalKv(env),
  });
}
