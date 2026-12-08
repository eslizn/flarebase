import { materializeConfig, type FlareBaseConfig } from '@flarebase/shared';
import { counter } from './rate-limit-counter.js';
import { assertReleaseRuntimeIntegrity } from './release-runtime-integrity.js';
import { getMergedRuntimeConfig } from './runtime-settings.js';

const RUNTIME_CONFIG_GLOBAL_KEY = '__FLAREBASE_RUNTIME_CONFIG__';

/**
 * Runtime config singleton — set once at Worker startup via setConfig().
 */
let _runtimeConfig: FlareBaseConfig | null = null;

function readGlobalRuntimeConfig(): FlareBaseConfig | null {
  if (typeof globalThis !== 'object' || globalThis === null) {
    return null;
  }

  const candidate = (globalThis as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  return candidate as FlareBaseConfig;
}

/**
 * Inject the static bundled config into the singleton. (§13)
 * Must be called at Worker startup before any request is served.
 */
export function setConfig(config: FlareBaseConfig): void {
  const normalized = materializeConfig(config);
  const configChanged = _runtimeConfig !== null;
  _runtimeConfig = normalized;

  if (typeof globalThis === 'object' && globalThis !== null) {
    (globalThis as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL_KEY] = normalized;
  }

  // Reset rate limit counters when config changes (e.g. hot-reload in dev)
  // to avoid stale counters blocking requests under new limits.
  if (configChanged) {
    counter.reset();
  }
}

/**
 * Get the current FlareBase config.
 * Non-release compatibility priority: request-scoped FLAREBASE_CONFIG →
 * setConfig() singleton → {}. A bundled release singleton is authoritative.
 */
export function parseBaseConfig(env?: unknown): FlareBaseConfig {
  let runtimeConfig = _runtimeConfig;
  if (runtimeConfig === null) {
    const globalConfig = readGlobalRuntimeConfig();
    if (globalConfig !== null) {
      _runtimeConfig = globalConfig;
      runtimeConfig = globalConfig;
    }
  }

  assertReleaseRuntimeIntegrity(
    runtimeConfig,
    env && typeof env === 'object' && !Array.isArray(env)
      ? env as Record<string, unknown>
      : undefined,
  );

  const envConfig = parseEnvConfig(env);
  return envConfig ?? runtimeConfig ?? {};
}

export function parseConfig(env?: unknown): FlareBaseConfig {
  return getMergedRuntimeConfig(parseBaseConfig(env), env);
}

function parseEnvConfig(env?: unknown): FlareBaseConfig | null {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return null;
  }

  const rawConfig = (env as Record<string, unknown>).FLAREBASE_CONFIG;
  if (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
    return materializeConfig(rawConfig as FlareBaseConfig);
  }

  if (typeof rawConfig !== 'string' || rawConfig.trim().length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConfig);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? materializeConfig(parsed as FlareBaseConfig)
    : null;
}
