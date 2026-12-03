import type { DurableActorBinding } from '@flarebase/adapter-realtime';
import { createD1AuthRecords } from '@flarebase/adapter-sql/auth-port';
import type { AuthPort } from '@flarebase/ports';
import { cloudflareOAuthState } from './oauth-state.js';

export { createD1AuthRecords };

/** Compose the records and OAuth state ports without exposing a native database. */
export function cloudflareAuth<Id>(bindings: {
  DB?: unknown;
  AUTH: DurableActorBinding<Id, Request, Response>;
}): AuthPort {
  return {
    get records() { return createD1AuthRecords(bindings.DB); },
    oauthState: cloudflareOAuthState(bindings.AUTH),
  };
}
