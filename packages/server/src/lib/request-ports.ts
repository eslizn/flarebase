import { cloudflareAnalytics, cloudflareAssets, cloudflareAuth, cloudflareEmail, cloudflareKv, cloudflareNamedKv, cloudflarePush, cloudflareRateLimit, cloudflareRuntime, cloudflareVector } from '@flarebase/platform-cloudflare';
import type { AnalyticsPort, AssetsPort, EmailPort, KvPort, OAuthStatePort, PushPort, RateLimitPort, RuntimeBackground, RuntimePort, VectorPort } from '@flarebase/ports';
import type { EmailConfig, FlareBaseConfig, PushConfig } from '@flarebase/shared';
import type { Env } from '../types.js';
import { parseConfig } from './runtime-config.js';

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

export function getInternalKvPort(env: Pick<Env, 'KV'> | undefined): KvPort | undefined {
  return env?.KV ? cloudflareKv(env.KV) : undefined;
}

export function requireInternalKvPort(env: Pick<Env, 'KV'>): KvPort {
  const kv = getInternalKvPort(env);
  if (!kv) throw new Error('The internal KV binding is not available.');
  return kv;
}

/** Explicit namespace configuration for trusted function use; HTTP excludes the internal binding separately. */
export function getNamedKvPort(config: FlareBaseConfig | undefined, env: object | undefined, name: string): KvPort | undefined {
  const catalog = config?.kv;
  if (!catalog || !Object.hasOwn(catalog, name)) return undefined;
  const binding = catalog[name]?.binding;
  return binding ? cloudflareNamedKv(env, binding) : undefined;
}

export function getAssetPort(env: Pick<Env, 'ASSETS'>): AssetsPort | undefined {
  return cloudflareAssets(env.ASSETS);
}

export function getRateLimitCeiling(env: Env | undefined, group: string): RateLimitPort | undefined {
  if (!env || !Object.hasOwn(ceilingBindings, group)) return undefined;
  return cloudflareRateLimit(env[ceilingBindings[group as keyof typeof ceilingBindings]]);
}

export function getVectorPort(
  env: Env,
  indexName: string,
  config: { binding?: string; dimensions: number; metric: string },
): VectorPort | undefined {
  const name = config.binding ?? `VECTORIZE_${indexName.toUpperCase()}`;
  return cloudflareVector((env as unknown as Record<string, unknown>)[name], config);
}

export function getAnalyticsPort(
  env: Pick<Env, 'ANALYTICS' | 'LOGS' | 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>,
  execution?: RuntimeBackground,
): AnalyticsPort | undefined {
  return cloudflareAnalytics({
    dataset: env.ANALYTICS,
    logs: env.LOGS,
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.CF_API_TOKEN,
  }, execution);
}

export function getEmailPort(config: EmailConfig | undefined, env?: Env): EmailPort | null {
  return cloudflareEmail(config, env);
}

export function getPushPort(config: PushConfig | undefined, env: Env): PushPort | null {
  return cloudflarePush(config, env);
}

export function getOAuthStatePort(env: Pick<Env, 'AUTH'>): OAuthStatePort {
  return cloudflareAuth<DurableObjectId>(env).oauthState;
}

export function getRuntimePort(env?: unknown, execution?: RuntimeBackground): RuntimePort {
  const bindings = env && typeof env === 'object' && !Array.isArray(env)
    ? env as Record<string, unknown> : undefined;
  return cloudflareRuntime({
    mode: bindings?.FLAREBASE_RUNTIME_MODE,
    gatewaySecret: bindings?.FLAREBASE_SELF_HOST_GATEWAY_SECRET,
    operatorProxyOptIn: () => typeof bindings?.trustSelfHostedProxy === 'boolean'
      ? bindings.trustSelfHostedProxy : parseConfig(env).trustSelfHostedProxy === true,
  }, execution);
}

type RuntimeContextSource = { readonly env?: unknown; readonly executionCtx?: RuntimeBackground };

export function getRequestRuntime(context: RuntimeContextSource): RuntimePort {
  let execution: RuntimeBackground | undefined;
  try {
    execution = context.executionCtx;
  } catch {
    // Hono requests without a host execution context cannot extend their lifetime.
  }
  return getRuntimePort(context.env, execution);
}

export function requireRequestBackground(context: RuntimeContextSource): RuntimeBackground {
  const background = getRequestRuntime(context).background;
  if (!background) throw new Error('This request has no runtime background context.');
  return background;
}
