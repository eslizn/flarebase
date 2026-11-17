import type { FlareBaseConfig } from '@flarebase/shared';

// These identifiers are replaced with boolean literals only by CLI-owned
// bundles. Worker vars/secrets live on the request env object and therefore
// cannot satisfy either check.
declare const FLAREBASE_TEST_BUILD: boolean | undefined;
declare const FLAREBASE_LOCAL_DEV_BUILD: boolean | undefined;

/**
 * Bindings that are useful for local/test compatibility but must not replace
 * bundled production authority. URL overrides can receive auth tokens or full
 * email bodies, so accepting them in release mode would create an exfiltration
 * path even when flarebase.config.ts itself is safe.
 */
export const RELEASE_PROTECTED_RUNTIME_BINDINGS = [
  'FLAREBASE_CONFIG',
  'FLAREBASE_TEST',
  'FLAREBASE_TEST_BUILD',
  'FLAREBASE_LOCAL_DEV_BUILD',
  'FLAREBASE_DEV_SIDECAR_PORT',
  'FLAREBASE_INTERNAL_WORKER_URL',
  'FLAREBASE_EMAIL_API_URL',
  'FLAREBASE_SMS_API_URL',
  'FLAREBASE_APP_WEB_VERIFY_EMAIL_URL',
  'FLAREBASE_APP_WEB_RESET_PASSWORD_URL',
  'FLAREBASE_APP_WEB_MAGIC_LINK_URL',
  'FLAREBASE_APP_WEB_CHANGE_EMAIL_URL',
  'FLAREBASE_USE_TEST_CONFIG',
  'VITEST',
  'VITEST_WORKER_ID',
  'VITEST_POOL_ID',
] as const;

export function isTrustedFlareBaseTestBuild(): boolean {
  return typeof FLAREBASE_TEST_BUILD !== 'undefined'
    && FLAREBASE_TEST_BUILD === true;
}

export function isTrustedFlareBaseLocalDevBuild(): boolean {
  return typeof FLAREBASE_LOCAL_DEV_BUILD !== 'undefined'
    && FLAREBASE_LOCAL_DEV_BUILD === true;
}

export function collectReleaseRuntimeIntegrityViolations(
  runtimeBindings: Record<string, unknown> | undefined,
  trustedTestBuild: boolean,
  trustedLocalDevBuild = false,
): string[] {
  if (!runtimeBindings) return [];

  // The dedicated test bundle intentionally uses request-scoped config and
  // mock endpoints. The local-dev bundle gets one much narrower exception:
  // its loopback sidecar port, and only together with the CLI-owned runtime
  // mode. A runtime binding named like either build marker never grants trust.
  const trustedLocalSidecar = trustedLocalDevBuild
    && runtimeBindings.FLAREBASE_RUNTIME_MODE === 'local-development';
  const reserved: string[] = RELEASE_PROTECTED_RUNTIME_BINDINGS.filter((name) => {
    if (runtimeBindings[name] === undefined) return false;
    if (name === 'FLAREBASE_LOCAL_DEV_BUILD') return true;
    if (trustedTestBuild) return false;
    if (trustedLocalSidecar && name === 'FLAREBASE_DEV_SIDECAR_PORT') return false;
    return true;
  });

  // NODE_ENV is ambient in many self-hosted Node processes; only the value
  // that actually selects the bundled test config is forbidden here.
  if (!trustedTestBuild && runtimeBindings.NODE_ENV === 'test') reserved.push('NODE_ENV');

  // FLAREBASE_RUNTIME_MODE is an intentional CLI-owned public binding. Reject
  // malformed values even in a trusted test build.
  const runtimeMode = runtimeBindings.FLAREBASE_RUNTIME_MODE;
  if (
    runtimeMode !== undefined
    && runtimeMode !== 'cloudflare'
    && runtimeMode !== 'local-development'
    && runtimeMode !== 'self-hosted'
  ) reserved.push('FLAREBASE_RUNTIME_MODE');

  return reserved;
}

export function assertReleaseRuntimeIntegrity(
  runtimeConfig: FlareBaseConfig | null,
  runtimeBindings: Record<string, unknown> | undefined,
): void {
  if (runtimeConfig?.release !== true || !runtimeBindings) return;

  const reserved = collectReleaseRuntimeIntegrityViolations(
    runtimeBindings,
    isTrustedFlareBaseTestBuild(),
    isTrustedFlareBaseLocalDevBuild(),
  );
  if (reserved.length === 0) return;

  throw new Error(
    `Release config integrity violation: protected runtime binding(s) ${reserved.join(', ')} `
    + 'cannot override bundled release behavior. Remove the legacy Worker var/secret and configure the production value in flarebase.config.ts.',
  );
}
