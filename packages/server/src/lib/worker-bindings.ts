import { cloudflareAnalytics } from './cloudflare/analytics.js';
import { cloudflareOAuthState } from './cloudflare/oauth-state.js';
import { createEmailProvider as cloudflareEmail } from './cloudflare/email-provider.js';
import { cloudflareKv, cloudflareNamedKv } from './cloudflare/kv.js';
import { createPushProvider as cloudflarePush } from './cloudflare/push-provider.js';
import { cloudflareVector } from './cloudflare/vector.js';
import type { Analytics } from './cloudflare/analytics-data.js';
import type { EmailSender } from './cloudflare/email-types.js';
import type { WorkerKv } from './cloudflare/binding-types.js';
import type { OAuthStateCoordinator } from './cloudflare/oauth-state-types.js';
import type { PushSender } from './cloudflare/push-types.js';
import type { WorkerBackground } from './cloudflare/runtime-types.js';
import type { VectorIndex } from './cloudflare/vector-types.js';
import { FlareBaseError, type EmailConfig, type FlareBaseConfig, type PushConfig } from '@flarebase/shared';
import type { Env } from '../types.js';
import { getCachedRuntimeSettings } from './runtime-settings.js';

const ceilingBindings = {
  global: 'GLOBAL_RATE_LIMITER',
  db: 'DB_RATE_LIMITER',
  storage: 'STORAGE_RATE_LIMITER',
  functions: 'FUNCTIONS_RATE_LIMITER',
  events: 'EVENTS_RATE_LIMITER',
  auth: 'AUTH_RATE_LIMITER',
  authSignin: 'AUTH_SIGNIN_RATE_LIMITER',
  authSignup: 'AUTH_SIGNUP_RATE_LIMITER',
} as const satisfies Record<string, keyof Env>;

export function getInternalKv(env: Pick<Env, 'KV'> | undefined): WorkerKv | undefined {
  return env?.KV ? cloudflareKv(env.KV) : undefined;
}

export function requireInternalKv(env: Pick<Env, 'KV'>): WorkerKv {
  const kv = getInternalKv(env);
  if (!kv) throw new Error('The internal KV binding is not available.');
  return kv;
}

/** Explicit namespace configuration for trusted function use; HTTP excludes the internal binding separately. */
export function getNamedKv(config: FlareBaseConfig | undefined, env: object | undefined, name: string): WorkerKv | undefined {
  const catalog = config?.kv;
  if (!catalog || !Object.hasOwn(catalog, name)) return undefined;
  const binding = catalog[name]?.binding;
  return binding ? cloudflareNamedKv(env, binding) : undefined;
}

export function getRateLimitCeiling(env: Env | undefined, group: string): RateLimit | undefined {
  if (!env || !Object.hasOwn(ceilingBindings, group)) return undefined;
  return env[ceilingBindings[group as keyof typeof ceilingBindings]];
}

export function getVectorIndex(
  env: Env,
  indexName: string,
  config: { binding?: string; dimensions: number; metric: string },
): VectorIndex | undefined {
  const name = config.binding ?? `VECTORIZE_${indexName.toUpperCase()}`;
  return cloudflareVector((env as unknown as Record<string, unknown>)[name], config);
}

export function getAnalytics(
  env: Pick<Env, 'ANALYTICS' | 'LOGS' | 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>,
  execution?: WorkerBackground,
): Analytics | undefined {
  return cloudflareAnalytics({
    dataset: env.ANALYTICS,
    logs: env.LOGS,
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.CF_API_TOKEN,
  }, execution);
}

export function getEmailSender(config: EmailConfig | undefined, env?: Env): EmailSender | null {
  return cloudflareEmail(config, env);
}

export function getPushSender(config: PushConfig | undefined, env: Env): PushSender | null {
  const hasRuntimeServiceAccount = Boolean(getCachedRuntimeSettings(env)?.push?.fcm?.serviceAccount);
  return cloudflarePush(config, env, { preferConfigServiceAccount: hasRuntimeServiceAccount });
}

export function getOAuthStateCoordinator(env: Pick<Env, 'AUTH'>): OAuthStateCoordinator {
  if (!env.AUTH) {
    throw new FlareBaseError(
      503,
      'OAuth state coordinator (AUTH Durable Object) is not configured for this Worker.',
      undefined,
      'oauth-not-configured',
    );
  }
  return cloudflareOAuthState(env.AUTH);
}

type RuntimeContextSource = { readonly executionCtx?: WorkerBackground };

export function getRequestBackground(context: RuntimeContextSource): WorkerBackground | undefined {
  let execution: WorkerBackground | undefined;
  try {
    execution = context.executionCtx;
  } catch {
    // Hono requests without a host execution context cannot extend their lifetime.
  }
  return execution;
}

export function requireRequestBackground(context: RuntimeContextSource): WorkerBackground {
  const background = getRequestBackground(context);
  if (!background) throw new Error('This request has no runtime background context.');
  return background;
}
