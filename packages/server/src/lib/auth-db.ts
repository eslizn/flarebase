import { createD1AuthRecords } from './cloudflare/database/d1-auth-records.js';
import type { AuthRecords } from './cloudflare/database/auth-record-types.js';

export type { AuthRecords as AuthDb } from './cloudflare/database/auth-record-types.js';

/** Use only the deployment-owned primary binding for authentication. */
export function resolveAuthDb(env: Record<string, unknown>): AuthRecords {
  return createD1AuthRecords(env.DB);
}

/** Trusted function contexts can fall back to HTTP when no local auth store is bound. */
export function getOptionalAuthRecords(env?: object): AuthRecords | undefined {
  const primary = (env as { DB?: unknown } | undefined)?.DB;
  return primary ? resolveAuthDb({ DB: primary }) : undefined;
}
