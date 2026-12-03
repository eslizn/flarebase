import { createD1AuthRecords } from '@flarebase/platform-cloudflare/auth-storage';
import type { AuthRecordsPort } from '@flarebase/ports';

export type { AuthRecordsPort as AuthDb } from '@flarebase/ports';

/** Use only the deployment-owned primary binding for authentication. */
export function resolveAuthDb(env: Record<string, unknown>): AuthRecordsPort {
  return createD1AuthRecords(env.DB);
}

/** Trusted function contexts can fall back to HTTP when no local auth store is bound. */
export function getOptionalAuthRecords(env?: object): AuthRecordsPort | undefined {
  const primary = (env as { DB?: unknown } | undefined)?.DB;
  return primary ? resolveAuthDb({ DB: primary }) : undefined;
}
