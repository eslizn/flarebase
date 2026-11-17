import { materializeConfig, type FlareBaseConfig } from '@flarebase/shared';
import { assertReleaseRuntimeIntegrity } from './release-runtime-integrity.js';

function hasConfigContent(config: unknown): config is FlareBaseConfig {
  return Boolean(
    config &&
    typeof config === 'object' &&
    !Array.isArray(config) &&
    Object.keys(config as Record<string, unknown>).length > 0,
  );
}

function shouldPreferTestConfig(
  processEnv: Record<string, string | undefined> | undefined,
): boolean {
  if (!processEnv) {
    return false;
  }

  if (processEnv.FLAREBASE_USE_TEST_CONFIG === '1' || processEnv.FLAREBASE_USE_TEST_CONFIG === 'true') {
    return true;
  }

  if (processEnv.VITEST === '1' || processEnv.VITEST === 'true') {
    return true;
  }

  if ((processEnv.VITEST_WORKER_ID ?? '').trim().length > 0) {
    return true;
  }

  if ((processEnv.VITEST_POOL_ID ?? '').trim().length > 0) {
    return true;
  }

  return processEnv.NODE_ENV === 'test';
}

async function loadMaterializedTestConfig(
  loadTestConfig: () => Promise<unknown>,
): Promise<FlareBaseConfig | null> {
  let resolvedConfig: unknown = null;
  try {
    const mod = await loadTestConfig();
    resolvedConfig = (mod as { default?: unknown })?.default ?? mod;
  } catch {
    // Test-only config is optional in packaged/runtime environments.
  }

  if (!hasConfigContent(resolvedConfig)) {
    return null;
  }

  return materializeConfig(resolvedConfig as FlareBaseConfig);
}

export function parseProcessEnvConfig(
  processEnv: Record<string, string | undefined> | undefined,
): FlareBaseConfig | null {
  const rawConfig = processEnv?.FLAREBASE_CONFIG;
  if (!rawConfig || rawConfig.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawConfig) as FlareBaseConfig;
    if (!hasConfigContent(parsed)) {
      return null;
    }

    return materializeConfig(parsed);
  } catch {
    return null;
  }
}

export async function resolveStartupConfig(
  generatedConfig: unknown,
  loadTestConfig: () => Promise<unknown>,
  processEnv: Record<string, string | undefined> | undefined,
  options?: { preferTestConfig?: boolean },
): Promise<FlareBaseConfig | null> {
  const materializedGeneratedConfig = hasConfigContent(generatedConfig)
    ? materializeConfig(generatedConfig as FlareBaseConfig)
    : null;

  // A bundled release config is deployment authority. Legacy process-env
  // config/test bindings must never replace it, even with malformed JSON or
  // when a test-config preference flag is also present.
  if (materializedGeneratedConfig?.release === true) {
    assertReleaseRuntimeIntegrity(materializedGeneratedConfig, processEnv);
    return materializedGeneratedConfig;
  }

  const processEnvConfig = parseProcessEnvConfig(processEnv);
  if (processEnvConfig) {
    return processEnvConfig;
  }

  if (options?.preferTestConfig || shouldPreferTestConfig(processEnv)) {
    const preferredTestConfig = await loadMaterializedTestConfig(loadTestConfig);
    if (preferredTestConfig) {
      return preferredTestConfig;
    }
  }

  if (materializedGeneratedConfig) {
    return materializedGeneratedConfig;
  }

  return loadMaterializedTestConfig(loadTestConfig);
}
