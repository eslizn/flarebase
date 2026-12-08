import { readPublishedWorkerMigrationTag, readPublishedWorkerMigrationTagOptional } from '../lib/cloudflare/deploy.js';
import { hasStagedManagedDoMigrations, loadTableStorageMigrationOrder, persistTableStorageMigrationOrder, verifyStagedMigrationBase } from '../lib/table-storage-migrations.js';
import { Command } from 'commander';
import { resolveDatabaseTables, type FlareBaseConfig } from '@flarebase/shared';
import {
  ensurePrimaryD1Ownership, finalizePrimaryD1Ownership, resolveCompletedPrimaryD1,
  type PrimaryD1Target,
} from '../lib/primary-d1-ownership.js';
import {
  ensureKvOwnership, finalizeKvOwnership, isOwnedKv, planKvBindings, type KvBindingPlan,
} from '../lib/cloudflare-kv-ownership.js';
import {
  finalizeVectorizeOwnership, planVectorizeBindings, provisionVectorizeOwnership, type VectorizeBinding,
} from '../lib/cloudflare-vectorize-ownership.js';
import { finalizeR2Ownership, planR2Bindings, provisionR2Ownership, type R2Binding } from '../lib/cloudflare-r2-ownership.js';
import {
  ensureWorkerOwnership, finalizeWorkerOwnership, requireWorkerOwnership, toWorkerOwnership,
} from '../lib/cloudflare-worker-ownership.js';
import { finalizeTurnstileOwnership, openTurnstileOwnership, ownedTurnstileFromManifest, turnstileManifestRecord } from '../lib/cloudflare-turnstile-ownership.js';
import { execFileSync } from 'node:child_process';
import {
  parseD1DatabaseListOutput, parseKvNamespaceListOutput, parseWranglerJsonOutput,
  registerDeploySubprocessTimeout, type DeployLease, type WranglerResourceRunner,
} from '../lib/cloudflare/deploy.js';
import { bindCloudflareDeploy } from '../lib/bind-cloudflare-deploy.js';
import { wranglerHint } from '../lib/wrangler.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import chalk from 'chalk';
import { loadConfigSafe } from '../lib/load-config.js';
import { resolveRateLimitBindings } from '../lib/rate-limit-bindings.js';
import {
  buildRouteName,
  detectExports,
  generateFunctionRegistry,
  scanFunctions,
  validateRouteNames,
} from '../lib/function-registry.js';
import {
  generateTempWranglerToml,
  isSafeWorkerBindingName,
  RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS,
  type ProvisionedBinding,
} from '../lib/deploy-shared.js';
import {
  buildSnapshot,
  loadSnapshot,
  saveSnapshot,
  detectDestructiveChanges,
  filterAutoPassChanges,
  handleDestructiveChanges,
} from '../lib/schema-check.js';
import { isCliStructuredError, raiseCliError, raiseNeedsInput } from '../lib/agent-contract.js';
import {
  resolveOptionalServiceKey,
} from '../lib/resolve-options.js';
import { readExplicitEnvFile } from '../lib/env-file.js';
import { ensureCloudflareAuth, ensureWranglerToml, resolveApiToken } from '../lib/cf-auth.js';
import { spin } from '../lib/spinner.js';
import { isJson, isNonInteractive, isQuiet } from '../lib/cli-context.js';
import {
  finalizeTurnstileProvision,
  injectCaptchaSiteKey,
  provisionTurnstile,
  type TurnstileProvisionResult,
} from '../lib/turnstile-provision.js';
import {
  DEPLOY_CONTROL_WORKER_SECRET_NAMES,
  listWranglerSecretNames,
  RESERVED_HOSTED_WORKER_SECRET_NAMES,
} from '../lib/wrangler-secrets.js';
import {
  assertCloudflareAccountContinuity,
  normalizeProvenCloudflareWorkerOrigin,
  readCloudflareDeployManifest,
  writeCloudflareDeployManifest,
  type CloudflareResourceRecord,
  type CloudflareDeployManifest,
} from '../lib/cloudflare-deploy-manifest.js';
import { parseWranglerResourceConfig } from '../lib/cloudflare-wrangler-resources.js';
import {
  buildManagedWorkerResourceName,
} from '../lib/managed-resource-names.js';
import {
  resolveProjectWorkerName,
  resolveProjectWranglerPath,
} from '../lib/project-runtime.js';
import { syncAppBundle } from '../lib/app-bundle.js';
import {
  ensureBootstrapAdmin,
  normalizeAdminEmail,
  promptValue,
  validateAdminEmail,
  type EnsureBootstrapAdminResult,
} from '../lib/admin-bootstrap.js';

const ANSI_ESCAPE_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, 'g');
const PROJECT_POST_SCAFFOLD_HOOK_TIMEOUT_MS = 5 * 60_000;
const PERSISTED_SECRETS_MAX_BYTES = 64 * 1024;
const PERSISTED_SECRETS_MAX_ENTRIES = 256;
const PERSISTED_SECRET_VALUE_MAX_BYTES = 16 * 1024;
const MANAGED_SECRET_NAMES = ['SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET'] as const;



export function extractWorkerUrlFromWranglerDeployOutput(output: string): string {
  const matches = [...output.matchAll(/https:\/\/[^\s<>"'`]+/g)].map((match) => match[0]);
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    try {
      if (new URL(matches[index]).hostname.toLowerCase().endsWith('.workers.dev')) {
        return matches[index];
      }
    } catch {
      // Ignore malformed URL-like output and keep scanning older candidates.
    }
  }
  return '';
}

export function extractWorkerVersionIdFromWranglerDeployOutput(output: string): string | null {
  const normalized = output.replace(ANSI_ESCAPE_REGEX, '');
  const matches = [...normalized.matchAll(
    /(?:Current|Worker)\s+Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
  )];
  return matches.at(-1)?.[1] ?? null;
}

const TEMP_DEPLOY_SECRET_PATTERN = /^\.deploy-secrets-(\d+)-[0-9a-f]{12}\.json$/;

function removeTempDeploySecretFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already removed or never created.
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function scavengeStaleDeploySecrets(flarebaseDir: string): string[] {
  if (!existsSync(flarebaseDir)) return [];
  const removed: string[] = [];
  const now = Date.now();
  for (const entry of readdirSync(flarebaseDir)) {
    const match = entry.match(TEMP_DEPLOY_SECRET_PATTERN);
    if (!match) continue;
    const path = join(flarebaseDir, entry);
    const ownerPid = Number(match[1]);
    let oldEnoughToOverridePidReuse = false;
    try {
      oldEnoughToOverridePidReuse = now - statSync(path).mtimeMs > 24 * 60 * 60 * 1000;
    } catch {
      continue;
    }
    if (processIsAlive(ownerPid) && !oldEnoughToOverridePidReuse) continue;
    removeTempDeploySecretFile(path);
    if (!existsSync(path)) removed.push(path);
  }
  return removed;
}

/** Register synchronous cleanup for normal completion, parent exit, and the
 * catchable termination signals. Signal forwarding preserves conventional
 * 130/143 exit behavior after the secret file is removed. */
export function registerDeploySecretCleanup(path: string): () => void {
  let active = true;
  const cleanupFile = () => {
    if (!active) return;
    removeTempDeploySecretFile(path);
  };
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  const unregister = () => {
    process.off('exit', cleanupFile);
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const handler = () => {
      cleanupFile();
      active = false;
      unregister();
      process.kill(process.pid, signal);
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
  process.once('exit', cleanupFile);

  return () => {
    if (!active) return;
    cleanupFile();
    active = false;
    unregister();
  };
}

function resolveWorkerNameFromProject(projectDir: string): string {
  return resolveProjectWorkerName(projectDir);
}

function resolveDeployedWorkerUrl(projectDir: string, deployOutput: string): string {
  // Only Wrangler's response proves which Worker was just published. A stale
  // global FLAREBASE_URL or a guessed workers.dev hostname can belong to a
  // different account/project and must never become destructive manifest
  // authority. Keep the URL empty when Wrangler does not report one.
  const workerName = resolveWorkerNameFromProject(projectDir);
  return normalizeProvenCloudflareWorkerOrigin(
    workerName,
    extractWorkerUrlFromWranglerDeployOutput(deployOutput),
  );
}

function parseBootstrapAdminOrigin(value: string): URL {
  const origin = URL.canParse(value) ? new URL(value) : undefined;
  if (origin && origin.protocol === 'https:' && origin.href === `${origin.origin}/` && !origin.port) {
    return origin;
  }
  raiseCliError({
    code: 'deploy_invalid_bootstrap_admin_url',
    field: 'bootstrapAdminUrl',
    message: '--bootstrap-admin-url must be an HTTPS origin with no credentials, path, or port.',
  });
}

export async function verifyBootstrapAdminDomain(
  origin: URL,
  accountId: string,
  workerName: string,
  apiToken: string,
): Promise<string> {
  let verified: boolean;
  try {
    const { worker } = bindCloudflareDeploy({ accountId, apiToken });
    verified = await worker.verifyDomain(workerName, origin.hostname);
  } catch (error) {
    raiseCliError({
      code: 'deploy_bootstrap_domain_lookup_failed',
      message: `Worker published. Cloudflare Custom Domain verification failed: ${(error as Error).message}`,
    });
  }
  if (!verified) {
    raiseCliError({
      code: 'deploy_unverified_bootstrap_admin_url',
      message: `Worker published. Cloudflare did not confirm ${origin.hostname} as an enabled Custom Domain for Worker '${workerName}'.`,
      hint: 'Check the Cloudflare account, Custom Domain binding, and credentials, then rerun deploy.',
    });
  }
  return origin.origin;
}

function createDeployAppBundle(
  projectDir: string,
  outputDir: string,
  configEvaluationEnv?: NodeJS.ProcessEnv,
  tableStorageMigrationOrder?: readonly string[],
  includeAdminAssets = true,
) {
  // Release values are runtime secrets, not build-time source. In particular,
  // never pass the runtime variables through injectedEnv because
  // that option intentionally writes literal values into generated-config.ts
  // for local development bundles.
  return syncAppBundle(projectDir, outputDir, {
    configEvaluationEnv,
    tableStorageMigrationOrder,
    includeAdminAssets,
  });
}

function reservedHostedRuntimeNames(names: Iterable<string>): string[] {
  const present = new Set(names);
  return RESERVED_HOSTED_WORKER_SECRET_NAMES.filter((name) => present.has(name));
}

function assertNoReservedReleaseSecretVars(vars: Record<string, string>): void {
  const reserved = reservedHostedRuntimeNames(Object.keys(vars));
  if (reserved.length === 0) return;

  throw new Error(
    `The deployment env file must not define protected hosted runtime binding(s): ${reserved.join(', ')}. `
    + 'Production config and email action URLs are bundled from flarebase.config.ts; test/mock endpoint overrides are local-only. '
    + 'Remove those exact entries; they are never valid production secrets.',
  );
}

function assertNoDeployOnlyReleaseSecretVars(vars: Record<string, string>): void {
  const present = new Set(Object.keys(vars));
  const forbidden = DEPLOY_CONTROL_WORKER_SECRET_NAMES.filter((name) => present.has(name));
  if (forbidden.length === 0) return;

  throw new Error(
    `The deployment env file must not define deploy/control credential(s): ${forbidden.join(', ')}. `
    + 'Pass deployment credentials through the CLI process environment instead. They are not Worker application secrets.',
  );
}

function assertNoActiveHostedDeployProcessOverrides(
  processEnv: Record<string, string | undefined>,
): void {
  const enabled = (name: string) => {
    const value = processEnv[name]?.trim().toLowerCase();
    return value === '1' || value === 'true';
  };
  const nonEmpty = (name: string) => (processEnv[name]?.trim().length ?? 0) > 0;
  const active: string[] = [];
  if (nonEmpty('FLAREBASE_CONFIG')) active.push('FLAREBASE_CONFIG');
  if (enabled('FLAREBASE_TEST')) active.push('FLAREBASE_TEST');
  if (nonEmpty('FLAREBASE_TEST_BUILD')) active.push('FLAREBASE_TEST_BUILD');
  if (nonEmpty('FLAREBASE_LOCAL_DEV_BUILD')) active.push('FLAREBASE_LOCAL_DEV_BUILD');
  if (nonEmpty('FLAREBASE_DEV_SIDECAR_PORT')) active.push('FLAREBASE_DEV_SIDECAR_PORT');
  if (nonEmpty('FLAREBASE_INTERNAL_WORKER_URL')) active.push('FLAREBASE_INTERNAL_WORKER_URL');
  if (nonEmpty('FLAREBASE_EMAIL_API_URL')) active.push('FLAREBASE_EMAIL_API_URL');
  if (nonEmpty('FLAREBASE_SMS_API_URL')) active.push('FLAREBASE_SMS_API_URL');
  if (enabled('FLAREBASE_USE_TEST_CONFIG')) active.push('FLAREBASE_USE_TEST_CONFIG');
  if (enabled('VITEST')) active.push('VITEST');
  if (nonEmpty('VITEST_WORKER_ID')) active.push('VITEST_WORKER_ID');
  if (nonEmpty('VITEST_POOL_ID')) active.push('VITEST_POOL_ID');
  if (processEnv.NODE_ENV?.trim().toLowerCase() === 'test') active.push('NODE_ENV');
  if (
    nonEmpty('FLAREBASE_RUNTIME_MODE')
    && processEnv.FLAREBASE_RUNTIME_MODE?.trim() !== 'cloudflare'
  ) active.push('FLAREBASE_RUNTIME_MODE');
  if (active.length === 0) return;

  throw new Error(
    `Hosted deploy cannot run with active local/test config override(s): ${active.join(', ')}. `
    + 'Unset them (NODE_ENV=production is allowed) and rerun so config evaluation and bundling use production authority.',
  );
}

function assertNoDeployOnlyRemoteWorkerSecrets(
  secretNames: Set<string>,
  allowMappedSelfDestructCredentials: boolean,
): void {
  const present = new Set(secretNames);
  const forbidden = DEPLOY_CONTROL_WORKER_SECRET_NAMES.filter((name) => {
    if (
      allowMappedSelfDestructCredentials
      && (name === 'CF_API_TOKEN' || name === 'CF_ACCOUNT_ID')
    ) return false;
    return present.has(name);
  });
  if (forbidden.length === 0) return;

  throw new Error(
    `The existing Worker still has deploy/control credential secret(s): ${forbidden.join(', ')}. `
    + 'Verify the Worker, then remove only those exact secrets with:\n  '
    + forbidden.map((name) => `npm run flarebase -- secret delete ${name}`).join('\n  ')
    + '\nFlareBase never deletes live secrets implicitly.',
  );
}

function assertNoReservedRemoteWorkerSecrets(secretNames: Set<string>): void {
  const reserved = reservedHostedRuntimeNames(secretNames);
  if (reserved.length === 0) return;

  const commands = reserved
    .map((name) => `npm run flarebase -- secret delete ${name}`)
    .join('\n  ');
  throw new Error(
    `The existing Worker still has reserved legacy secret(s): ${reserved.join(', ')}. `
    + 'They can override the bundled release config or enable test-only behavior, so deploy stopped before publishing. '
    + `After verifying this is the intended Worker, remove only those exact secrets explicitly:\n  ${commands}\n`
    + 'Then rerun deploy. FlareBase will not delete live Worker secrets implicitly.',
  );
}

function resolveCloudflareEmailBinding(
  config: Record<string, unknown> | null | undefined,
): string | undefined {
  const email = config?.email;
  if (!email || typeof email !== 'object' || Array.isArray(email)) return undefined;
  const emailConfig = email as { provider?: unknown; binding?: unknown };
  if (emailConfig.provider !== 'cloudflare') return undefined;

  const binding = emailConfig.binding ?? 'EMAIL';
  if (!isSafeWorkerBindingName(binding)) {
    throw new Error(
      'email.binding for provider "cloudflare" must be a JavaScript identifier '
      + 'such as EMAIL or TRANSACTIONAL_EMAIL.',
    );
  }
  if (reservedHostedRuntimeNames([binding]).length > 0) {
    throw new Error(
      `email.binding '${binding}' is reserved for FlareBase runtime integrity and cannot be used as a send_email binding.`,
    );
  }
  return binding;
}

function assertReleasePostDeployWorkerUrl(
  config: Record<string, unknown> | null,
  deployedWorkerUrl: string,
): void {
  if (config?.release !== true || deployedWorkerUrl) return;

  raiseCliError({
    code: 'deploy_post_publish_url_unproven',
    message: 'Worker deploy succeeded, but Wrangler did not report a verifiable workers.dev URL. Bootstrap admin and post-deploy verification were not run.',
    hint: 'Verify the published Worker and its HTTPS URL in Cloudflare, run `npm run flarebase -- admin bootstrap --url <worker-url>` to complete admin setup, then rerun deploy. The local deploy manifest was preserved without treating an unverified URL as authority.',
    details: {
      workerPublished: true,
      bootstrapAdminVerified: false,
    },
  });
}

export async function resolveAdminUrlFromRuntime(workerUrl: string): Promise<string | null> {
  if (!workerUrl) {
    return null;
  }

  let adminProbeUrl: string;
  try {
    adminProbeUrl = new URL('/admin', workerUrl).toString();
  } catch {
    return null;
  }

  try {
    const response = await fetch(adminProbeUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
      headers: { accept: 'text/html,application/json' },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      return location ? new URL(location, adminProbeUrl).toString() : null;
    }

    return response.status === 200 ? adminProbeUrl : null;
  } catch {
    return null;
  }
}

function parseDeployAdminBoolean(value: string, source: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  throw new Error(
    `Invalid FLAREBASE_ADMIN_ENABLED value '${value}' from ${source}. Expected true or false.`,
  );
}

export function resolveDeployAdminEnabled(
  options: { disableAdmin?: boolean; enableAdmin?: boolean },
  processEnv: Record<string, string | undefined>,
  releaseVars: Record<string, string>,
  config?: Record<string, unknown> | null,
): { enabled: boolean; explicitVarValue: 'true' | 'false' | undefined } {
  if (options.disableAdmin && options.enableAdmin) {
    raiseCliError({
      code: 'deploy_conflicting_admin_flags',
      message: 'Cannot specify both --disable-admin and --enable-admin.',
      hint: 'Pass only one flag (or rely on FLAREBASE_ADMIN_ENABLED / config.admin.enabled).',
    });
  }
  if (options.disableAdmin) {
    return { enabled: false, explicitVarValue: 'false' };
  }
  if (options.enableAdmin) {
    return { enabled: true, explicitVarValue: 'true' };
  }
  if (releaseVars.FLAREBASE_ADMIN_ENABLED !== undefined && releaseVars.FLAREBASE_ADMIN_ENABLED.trim() !== '') {
    const enabled = parseDeployAdminBoolean(releaseVars.FLAREBASE_ADMIN_ENABLED, 'env file');
    return { enabled, explicitVarValue: enabled ? 'true' : 'false' };
  }
  if (processEnv.FLAREBASE_ADMIN_ENABLED !== undefined && processEnv.FLAREBASE_ADMIN_ENABLED.trim() !== '') {
    const enabled = parseDeployAdminBoolean(processEnv.FLAREBASE_ADMIN_ENABLED, 'process environment');
    return { enabled, explicitVarValue: enabled ? 'true' : 'false' };
  }
  const adminConfig = config?.admin as { enabled?: unknown } | undefined;
  if (typeof adminConfig?.enabled === 'boolean') {
    return {
      enabled: adminConfig.enabled,
      explicitVarValue: adminConfig.enabled ? undefined : 'false',
    };
  }
  return { enabled: true, explicitVarValue: undefined };
}

/**
 * `npm run flarebase -- deploy` — Config bundling + functions bundling + wrangler deploy.
 * 1. Reads flarebase.config.ts
 * 2. Validates config
 * 3. Scans functions/ directory and generates Lazy Import registry
 * 4. Bundles config as JSON into Worker
 * 5. Runs wrangler deploy
 * 6. Sends warming request to db:_system DO
 */

/**
 * Validate config for known issues.
 */
export function validateConfig(
  config: Record<string, unknown>,
  warnings: string[],
  errors: string[],
): void {
  const SERVICE_KEY_KID_PATTERN = /^[A-Za-z0-9-]+$/;
  const auth = config.auth;
  if (auth && typeof auth === 'object' && (Object.hasOwn(auth, 'provider') || Object.hasOwn(auth, 'connectionString'))) {
    errors.push('auth.provider and auth.connectionString have been removed. Authentication uses the primary DB binding.');
  }

  // ─── Check 0: Release mode warning ───
  if (!config.release) {
    warnings.push(
      'release is false — all resources are accessible without access rules. ' +
        'Set release: true in flarebase.config.ts before production deployment.',
    );
  }

  // ─── Check 0b: Wildcard CORS in release mode ───
  // A wildcard origin lets any site call the API; unsafe for authenticated
  // production apps. Warn (don't hard-fail) when deploying a release build.
  if (config.release === true) {
    const cors = config.cors as { origin?: unknown } | undefined;
    const origin = cors?.origin;
    const hasWildcard = origin === '*'
      || (Array.isArray(origin) && origin.some((entry) => entry === '*'));
    if (hasWildcard) {
      warnings.push(
        "cors.origin is '*' with release: true — any website can call your API. " +
          'Set cors.origin to your production frontend origin(s) before deploying to production.',
      );
    }
  }

  const captcha = config.captcha;
  if (
    captcha
    && typeof captcha === 'object'
    && !Array.isArray(captcha)
    && (captcha as { failMode?: unknown }).failMode === 'open'
  ) {
    errors.push(
      'captcha.failMode="open" is restricted to the trusted local-development runtime. '
      + 'Cloud deployments must use failMode: "closed" (or omit failMode).',
    );
  }
  if (
    config.release === true
    && captcha
    && typeof captcha === 'object'
    && !Array.isArray(captcha)
    && Object.prototype.hasOwnProperty.call(captcha, 'secretKey')
  ) {
    errors.push(
      'Release CAPTCHA must not embed captcha.secretKey in flarebase.config.ts. '
      + 'Remove it and supply TURNSTILE_SECRET through --env-file or the CLI process environment.',
    );
  }

  try {
    resolveCloudflareEmailBinding(config);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : 'Invalid Cloudflare email binding.');
  }

  // ─── Check 1: Inline Service Key warning ───
  // Production deploys should use secretSource: 'dashboard' (Workers Secrets).
  // Inline secrets risk leaking via git commits.
  const serviceKeys = config.serviceKeys as
    | {
      keys?: Array<{
        kid?: string;
        tier?: string;
        secretSource?: string;
        secretRef?: string;
        inlineSecret?: string;
        constraints?: { tenant?: string; ipCidr?: string[] };
      }>;
    }
    | undefined;
  if (serviceKeys?.keys) {
    const seenKids = new Set<string>();
    for (const [index, key] of serviceKeys.keys.entries()) {
      if (!key.kid || typeof key.kid !== 'string') {
        errors.push(`serviceKeys.keys[${index}].kid is required and must be a string.`);
        continue;
      }

      if (!SERVICE_KEY_KID_PATTERN.test(key.kid)) {
        errors.push(
          `serviceKeys.keys[${index}].kid '${key.kid}' is invalid. ` +
            `Use letters, numbers, and hyphens only. ` +
            `Underscore is reserved by the structured key format 'jb_{kid}_{secret}'.`,
        );
      }

      if (seenKids.has(key.kid)) {
        errors.push(`Duplicate Service Key kid '${key.kid}'. Each serviceKeys.keys entry must be unique.`);
      } else {
        seenKids.add(key.kid);
      }

      if (key.secretSource === 'dashboard' && (!key.secretRef || typeof key.secretRef !== 'string')) {
        errors.push(
          `serviceKeys.keys[${index}] (${key.kid}): secretSource 'dashboard' requires a non-empty secretRef.`,
        );
      }

      if (key.secretSource === 'inline' && (!key.inlineSecret || typeof key.inlineSecret !== 'string')) {
        errors.push(
          `serviceKeys.keys[${index}] (${key.kid}): secretSource 'inline' requires a non-empty inlineSecret.`,
        );
      }
    }

    const inlineKeys = serviceKeys.keys.filter((k) => k.secretSource === 'inline');
    if (inlineKeys.length > 0) {
      const kids = inlineKeys.map((k) => k.kid ?? 'unknown').join(', ');
      warnings.push(
        `Service Key(s) [${kids}] use secretSource: 'inline' — ` +
          `inline secrets are stored in flarebase.config.ts and risk leaking via git. ` +
          `Use secretSource: 'dashboard' with Workers Secrets for production.`,
      );
    }

    const rootKeys = serviceKeys.keys.filter((k) => k.tier === 'root');
    if (
      rootKeys.length > 0
      && rootKeys.every((key) => !!key.constraints?.tenant || !!key.constraints?.ipCidr?.length)
    ) {
      warnings.push(
        'All root-tier Service Keys are request-scoped via tenant/ipCidr constraints. ' +
          'Internal FlareBase self-calls for auth hooks, storage hooks, and function admin helpers ' +
          'need at least one root-tier key without tenant/ipCidr constraints. Prefer a dedicated root key with secretRef: \'SERVICE_KEY\'.',
      );
    }
  }

  const adminConfig = config.admin;
  if (adminConfig !== undefined) {
    if (!adminConfig || typeof adminConfig !== 'object' || Array.isArray(adminConfig)) {
      errors.push('admin must be an object.');
    } else if (
      (adminConfig as { enabled?: unknown }).enabled !== undefined
      && typeof (adminConfig as { enabled?: unknown }).enabled !== 'boolean'
    ) {
      errors.push('admin.enabled must be a boolean.');
    }
  }

  const homepage = config.homepage;
  const isFunctionLike = (value: unknown): boolean =>
    typeof value === 'function' || value === '__FLAREBASE_FUNCTION__';
  if (homepage !== undefined && !isFunctionLike(homepage)) {
    if (!homepage || typeof homepage !== 'object' || Array.isArray(homepage)) {
      errors.push('homepage must be an object or handler function.');
    } else {
      const hp = homepage as Record<string, unknown>;
      const modes = ['html', 'text', 'json', 'redirect', 'handler'].filter(
        (key) => hp[key] !== undefined,
      );
      if (modes.length !== 1) {
        errors.push('homepage must specify exactly one of html, text, json, redirect, or handler.');
      }
      if (hp.html !== undefined && typeof hp.html !== 'string') {
        errors.push('homepage.html must be a string.');
      }
      if (hp.text !== undefined && typeof hp.text !== 'string') {
        errors.push('homepage.text must be a string.');
      }
      if (
        hp.json !== undefined
        && (!hp.json || typeof hp.json !== 'object' || Array.isArray(hp.json))
      ) {
        errors.push('homepage.json must be an object.');
      }
      if (
        hp.redirect !== undefined
        && (typeof hp.redirect !== 'string' || hp.redirect.trim().length === 0)
      ) {
        errors.push('homepage.redirect must be a non-empty string.');
      }
      if (hp.handler !== undefined && !isFunctionLike(hp.handler)) {
        errors.push('homepage.handler must be a function.');
      }
      if (hp.status !== undefined) {
        const status = hp.status;
        if (hp.redirect !== undefined) {
          if (typeof status !== 'number' || !Number.isInteger(status) || status < 300 || status > 399) {
            errors.push('homepage.status must be a 3xx integer when redirect is set.');
          }
        } else if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
          errors.push('homepage.status must be an integer between 100 and 599.');
        }
      }
      if (hp.headers !== undefined) {
        if (!hp.headers || typeof hp.headers !== 'object' || Array.isArray(hp.headers)) {
          errors.push('homepage.headers must be an object of string values.');
        } else {
          const forbiddenHeaders = new Set(['content-length', 'transfer-encoding']);
          for (const [name, value] of Object.entries(hp.headers as Record<string, unknown>)) {
            if (!name.trim() || typeof value !== 'string') {
              errors.push('homepage.headers must contain non-empty names and string values.');
              continue;
            }
            if (forbiddenHeaders.has(name.toLowerCase())) {
              errors.push(`homepage.headers cannot override ${name}.`);
              continue;
            }
            try {
              new Headers([[name, value]]);
            } catch {
              errors.push(`homepage.headers contains an invalid header: ${name}.`);
            }
          }
        }
      }
    }
  }

  try {
    resolveDatabaseTables(config as FlareBaseConfig);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : 'Invalid primary database schema.');
  }
}

/** Exported for testing */
export const _internals = {
  buildRouteName,
  detectExports,
  scanFunctions,
  generateFunctionRegistry,
  validateRouteNames,
  provisionKvNamespaces,
  provisionPrimaryD1,
  assertLeanCoreWranglerStorage,
  dedupeBindingConfigs,
  buildManagedWorkerResourceName,
  parseWranglerJsonOutput,
  parseKvNamespaceListOutput,
  parseD1DatabaseListOutput,
  dedupeManifestResources,
  assertRequiredBindingCoverage,
  assertCloudflareAccountContinuity,
  assertWorkerIdentityContinuity,
  createDeployAppBundle,
  assertReleasePostDeployWorkerUrl,
  resolveDeployedWorkerUrl,
  assertNoReservedReleaseSecretVars,
  assertNoDeployOnlyReleaseSecretVars,
  assertNoDeployOnlyRemoteWorkerSecrets,
  assertNoActiveHostedDeployProcessOverrides,
  assertNoReservedRemoteWorkerSecrets,
  resolveCloudflareEmailBinding,
  generateTempWranglerToml,
  provisionTurnstile,
  injectCaptchaSiteKey,
  resolveAdminUrlFromRuntime,
  resolveDeployAdminEnabled,
  resolveReleaseSecretVars,
  collectAuthEnvWarnings,
  scavengeStaleDeploySecrets,
  registerDeploySecretCleanup,
  registerDeploySubprocessTimeout,
  prepareAtomicDeploySecrets,
  extractWorkerVersionIdFromWranglerDeployOutput,
  runProjectPostScaffoldHook,
};

// ─── KV/D1/Vectorize Auto-Provisioning ───

function dedupeBindingConfigs<T extends { binding: string }>(
  config: Record<string, T>,
): Record<string, T> {
  const deduped: Record<string, T> = {};
  const seenBindings = new Set<string>();

  for (const [name, value] of Object.entries(config)) {
    if (!value || typeof value.binding !== 'string' || !value.binding.trim()) {
      throw new Error(`Resource '${name}' must declare a non-empty binding.`);
    }
    if (seenBindings.has(value.binding)) continue;
    deduped[name] = value;
    seenBindings.add(value.binding);
  }

  return deduped;
}

function assertRequiredBindingCoverage(
  resourceType: string,
  expectedBindings: Iterable<string>,
  bindings: Array<{ binding?: string }>,
): void {
  const actual = new Set(bindings.map((binding) => binding.binding).filter(Boolean));
  const missing = [...expectedBindings].filter((binding) => !actual.has(binding));
  if (missing.length > 0) {
    throw new Error(
      `Required ${resourceType} binding(s) were not provisioned: ${missing.join(', ')}. Deployment aborted.`,
    );
  }
}

function assertWorkerIdentityContinuity(
  previousManifest: ReturnType<typeof readCloudflareDeployManifest>,
  currentWorkerName: string,
): void {
  const previousWorkerName = previousManifest?.worker.name.trim();
  const currentName = currentWorkerName.trim();
  if (
    !previousWorkerName
    || previousWorkerName.toLowerCase() === currentName.toLowerCase()
  ) return;

  throw new Error(
    `Cloudflare Worker identity changed from '${previousWorkerName}' to '${currentName}'. `
    + 'Deploying under a new Worker name creates separate Durable Object storage and can make existing data appear lost. '
    + 'Use a fresh, isolated project for a different Worker; keep this manifest with the existing deployment.',
  );
}

function dedupeManifestResources(resources: CloudflareResourceRecord[]): CloudflareResourceRecord[] {
  const seen = new Map<string, CloudflareResourceRecord>();

  for (const resource of resources) {
    const logicalName = resource.binding ?? resource.name;
    const key = [resource.type, logicalName].join(':');
    seen.set(key, resource);
  }

  return Array.from(seen.values());
}

function provisionKvNamespaces(
  plan: KvBindingPlan,
  projectDir: string,
  target: PrimaryD1Target,
  manifest: ReturnType<typeof readCloudflareDeployManifest>,
  runner?: WranglerResourceRunner,
  wranglerPath = join(projectDir, 'wrangler.toml'),
  requireRecorded = false,
) {
  const { kv } = bindCloudflareDeploy({
    accountId: target.accountId, resourceConfig: { cwd: projectDir, configPath: wranglerPath }, runResource: runner,
  });
  return ensureKvOwnership({
    projectDir, target, manifest, plan, requireRecorded,
    list: () => kv.list().map(({ id, name }) => ({ id, title: name })),
    create: title => kv.create(title).id,
  });
}

async function assertLeanCoreWranglerStorage(
  wranglerPath: string,
  expected?: PrimaryD1Target & {
    id?: string; databaseName?: string; kv?: KvBindingPlan['external']; vectorize?: VectorizeBinding[]; r2?: R2Binding[];
  },
) {
  if (process.env.CLOUDFLARE_ENV?.trim()) {
    throw new Error('Lean Core deployment uses a single Worker. Unset CLOUDFLARE_ENV.');
  }

  // Use the pinned Wrangler parser too: quoted keys, dotted TOML keys, or inline
  // values can have storage semantics the template rewriter does not recognize.
  const { experimental_readRawConfig } = await import('wrangler');
  const { rawConfig, redirected } = experimental_readRawConfig(
    { config: wranglerPath },
    { useRedirectIfAvailable: true },
  );
  if (redirected) throw new Error('Lean Core deploy does not use redirected Wrangler configuration.');
  if (expected && (rawConfig.name !== expected.workerName
    || rawConfig.account_id?.toLowerCase() !== expected.accountId.toLowerCase())) {
    throw new Error('The Wrangler config does not match the selected Cloudflare account and Worker.');
  }
  const namedEnvironments = Object.values(rawConfig.env ?? {});
  const environmentHas = (key: string) => namedEnvironments.some(env =>
    env !== null && typeof env === 'object' && Object.hasOwn(env, key));
  if (rawConfig.hyperdrive !== undefined || environmentHas('hyperdrive')) {
    throw new Error('Hyperdrive bindings are not supported by the Lean Core deploy path.');
  }

  const databases = rawConfig.d1_databases ?? [];
  const rewriterBindings = parseWranglerResourceConfig(readFileSync(wranglerPath, 'utf8'));
  if (!Array.isArray(databases) || databases.length !== rewriterBindings.d1Databases.length
    || (rawConfig.d1_databases !== undefined && databases.length !== 1) || environmentHas('d1_databases')
    || databases.some(db => !db || db.binding !== 'DB' || !db.database_name
      || Object.keys(db).some(key => !['binding', 'database_name', 'database_id'].includes(key))
      || db.database_id !== (expected?.id ?? 'local'))) {
    throw new Error('Lean Core deploy does not adopt Wrangler D1 bindings. Keep only the DB placeholder with database_id = "local"; CLI-managed D1 ownership is stored separately.');
  }
  if (expected?.id && (databases.length !== 1 || databases[0].database_name !== expected.databaseName)) {
    throw new Error('The generated Wrangler config must bind exactly the verified primary DB.');
  }

  const kvBindings = rawConfig.kv_namespaces ?? [];
  if (environmentHas('kv_namespaces') || !Array.isArray(kvBindings)
    || (rawConfig.kv_namespaces !== undefined && kvBindings.length === 0)
    || rewriterBindings.kvNamespaces.length !== kvBindings.length) {
    throw new Error('Use root [[kv_namespaces]] blocks for Lean Core deployment.');
  }
  if (expected?.kv) {
    if (kvBindings.length !== expected.kv.length || expected.kv.some(({ binding, id }) => {
      const matching = kvBindings.filter(entry => entry?.binding === binding);
      return matching.length !== 1 || matching[0].id?.toLowerCase() !== id.toLowerCase();
    })) {
      throw new Error('The generated Wrangler config does not match the verified KV bindings.');
    }
  }
  const vectorize = rawConfig.vectorize ?? [];
  if (environmentHas('vectorize') || !Array.isArray(vectorize)
    || (rawConfig.vectorize !== undefined && vectorize.length === 0)
    || rewriterBindings.vectorizeIndexes.length !== vectorize.length) {
    throw new Error('Use root [[vectorize]] blocks for Lean Core deployment.');
  }
  if (expected?.vectorize && (vectorize.length !== expected.vectorize.length || expected.vectorize.some(({ binding, indexName }) => {
    const entries = vectorize.filter(entry => entry?.binding === binding);
    return entries.length !== 1 || entries[0].index_name !== indexName;
  }))) {
    throw new Error('The generated Wrangler config does not match the verified Vectorize bindings.');
  }
  const r2 = planR2Bindings(rawConfig.r2_buckets);
  if (environmentHas('r2_buckets') || (rawConfig.r2_buckets !== undefined && r2.length === 0)
    || rewriterBindings.r2Buckets.length !== r2.length) {
    throw new Error('Use root [[r2_buckets]] blocks for Lean Core deployment.');
  }
  if (expected?.r2 && (r2.length !== expected.r2.length || expected.r2.some(entry =>
    !r2.some(actual => actual.binding === entry.binding && actual.name === entry.name && actual.jurisdiction === entry.jurisdiction)))) {
    throw new Error('The generated Wrangler config does not match the verified R2 bindings.');
  }
  return { kv: rawConfig.kv_namespaces, vectorize: rawConfig.vectorize, r2 };
}

function provisionPrimaryD1(
  projectDir: string,
  target: PrimaryD1Target,
  previousManifest: ReturnType<typeof readCloudflareDeployManifest>,
  runner?: WranglerResourceRunner,
  wranglerPath = join(projectDir, 'wrangler.toml'),
  requireRecorded = false,
) {
  const { database } = bindCloudflareDeploy({
    accountId: target.accountId, resourceConfig: { cwd: projectDir, configPath: wranglerPath }, runResource: runner,
  });
  return ensurePrimaryD1Ownership({
    projectDir, target, previousManifest, requireRecorded,
    list: () => database.list().map(({ id, name }) => ({ uuid: id, name })),
    create: name => database.create(name).id,
  });
}

type PostScaffoldHookRunner = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: 'inherit'; timeout: number },
) => unknown;

export function runProjectPostScaffoldHook(
  projectDir: string,
  runner: PostScaffoldHookRunner = (command, args, options) =>
    execFileSync(command, args, options),
): void {
  const hookPath = join(projectDir, 'scripts', 'flarebase-post-scaffold.mjs');
  if (!existsSync(hookPath)) return;

  console.log(chalk.dim(`  Running project post-scaffold hook: ${basename(hookPath)}`));
  try {
    runner(process.execPath, [hookPath, '--project-dir', projectDir], {
      cwd: projectDir,
      stdio: 'inherit',
      timeout: PROJECT_POST_SCAFFOLD_HOOK_TIMEOUT_MS,
    });
  } catch (error) {
    const failure = error as { code?: unknown; signal?: unknown; message?: unknown };
    if (
      failure.code === 'ETIMEDOUT'
      || failure.signal === 'SIGTERM'
      || /timed?\s*out/i.test(String(failure.message ?? ''))
    ) {
      throw new Error(
        'Project post-scaffold hook exceeded 5 minutes and was terminated. '
        + 'Make scripts/flarebase-post-scaffold.mjs bounded and non-interactive, then retry.',
      );
    }
    throw new Error(
      `Project post-scaffold hook failed: ${String(failure.message ?? error)}`,
    );
  }
}

export const deployCommand = new Command('deploy')
  .alias('dp')
  .description('Deploy to Cloudflare')
  .option('--env-file <path>', 'Read application variables and secrets from this explicit file')
  .option('--dry-run', 'Validate config without deploying')
  .option('--disable-admin', 'Disable the Admin Dashboard (/admin and /admin/api/*) for this deployment')
  .option('--enable-admin', 'Explicitly enable the Admin Dashboard, overriding config or environment defaults')
  .option('--bootstrap-admin-email <email>', 'Bootstrap admin email to ensure for release deployments')
  .option('--bootstrap-admin-url <https-origin>', 'Verified Cloudflare Custom Domain for post-deploy checks')
  .option('--bootstrap-admin-password-file <path>', 'Read the bootstrap admin password from a file')
  .option('--bootstrap-admin-password-stdin', 'Read the bootstrap admin password from stdin')
  .option(
    '--if-destructive <action>',
    'Reject destructive schema changes; use reject (the default)',
    'reject',
  )
  .action(async (options: {
    dryRun?: boolean;
    envFile?: string;
    disableAdmin?: boolean;
    enableAdmin?: boolean;
    ifDestructive?: string;
    bootstrapAdminEmail?: string;
    bootstrapAdminUrl?: string;
    bootstrapAdminPasswordFile?: string;
    bootstrapAdminPasswordStdin?: boolean;
  }) => {
    if (options.disableAdmin && options.enableAdmin) {
      raiseCliError({
        code: 'deploy_conflicting_admin_flags',
        message: 'Cannot specify both --disable-admin and --enable-admin.',
        hint: 'Pass only one flag (or rely on FLAREBASE_ADMIN_ENABLED / config.admin.enabled).',
      });
    }
    if (options.ifDestructive !== undefined && options.ifDestructive !== 'reject') {
      raiseCliError({
        code: options.ifDestructive === 'reset' ? 'deploy_reset_local_only' : 'deploy_invalid_schema_action',
        field: 'ifDestructive',
        message: options.ifDestructive === 'reset'
          ? 'Cloudflare deploy cannot reset any database.'
          : '--if-destructive only accepts reject.',
        hint: 'Add a schema migration. To reset verified local D1 state only, run dev --reset-local-db separately.',
      });
    }
    const projectDir = resolve('.');
    const configPath = join(projectDir, 'flarebase.config.ts');
    const isDryRun = !!options.dryRun;
    const isTTY = !!process.stdin.isTTY;
    const bootstrapAdminOrigin = options.bootstrapAdminUrl === undefined
      ? undefined
      : parseBootstrapAdminOrigin(options.bootstrapAdminUrl);
    let bootstrapAdminEmail = options.bootstrapAdminEmail
      ? normalizeAdminEmail(options.bootstrapAdminEmail)
      : '';

    if (!existsSync(configPath)) {
      raiseCliError({
        code: 'deploy_config_not_found',
        message: 'flarebase.config.ts not found.',
        hint: 'Install FlareBase from Git and run `npm run flarebase -- init --no-dev`.',
      });
    }

    // The local manifest and Worker identity are safety authority even for a
    // dry run. Inspect them before hooks, bundling, or any Cloudflare call so
    // corruption/renames cannot produce a false-green preview.
    const storedPreviousManifest = readCloudflareDeployManifest(projectDir);
    assertWorkerIdentityContinuity(
      storedPreviousManifest,
      resolveWorkerNameFromProject(projectDir),
    );

    const tableStorageMigrationOrder = loadTableStorageMigrationOrder(
      projectDir, resolveWorkerNameFromProject(projectDir),
    );
    if (tableStorageMigrationOrder && storedPreviousManifest
      && (tableStorageMigrationOrder.accountId !== storedPreviousManifest.accountId
        || tableStorageMigrationOrder.workerId !== storedPreviousManifest.worker.ownership?.id)) {
      throw new Error('Table storage migrations do not match the recorded deployment identity.');
    }
    const sourceWrangler = resolveProjectWranglerPath(projectDir);
    const sourceBindings = sourceWrangler ? await assertLeanCoreWranglerStorage(sourceWrangler) : undefined;
    if (storedPreviousManifest) {
      const storedWorker = requireWorkerOwnership(storedPreviousManifest);
      ownedTurnstileFromManifest(storedPreviousManifest, storedWorker);
      resolveCompletedPrimaryD1(storedPreviousManifest, {
        accountId: storedPreviousManifest.accountId,
        workerName: resolveWorkerNameFromProject(projectDir),
      });
    }

    if (!isQuiet()) {
      console.log(chalk.blue(isDryRun ? '⚡ Validating FlareBase deploy...' : '⚡ Deploying FlareBase...'));
      console.log();
    }

    const functionsDir = join(projectDir, 'functions');

    let releaseVars: Record<string, string>;
    try {
      releaseVars = resolveReleaseSecretVars(options.envFile);
    } catch (error) {
      raiseCliError({
        code: 'deploy_reserved_release_secret',
        message: error instanceof Error ? error.message : 'Invalid deployment env file.',
        hint: 'Use --env-file for application variables. Keep deploy/control credentials in the CLI process environment.',
      });
    }
    try {
      assertNoActiveHostedDeployProcessOverrides(process.env);
    } catch (error) {
      raiseCliError({
        code: 'deploy_process_override_active',
        message: error instanceof Error ? error.message : 'Active local/test hosted deploy override detected.',
        hint: 'Unset the named local/test environment variables and rerun deploy. NODE_ENV=production is allowed.',
      });
    }
    const configEvaluationEnv = { ...process.env, ...releaseVars };

    // ─── Config Validation ───
    const warnings: string[] = [];
    const errors: string[] = [];
    let configJson: Record<string, unknown> | null = null;

    if (existsSync(configPath)) {
      try {
        configJson = loadConfigSafe(configPath, projectDir, { env: configEvaluationEnv });

        if (configJson) {
          validateConfig(configJson, warnings, errors);
          try {
            planKvBindings(configJson.kv as Record<string, { binding: string }> | undefined, sourceBindings?.kv);
          } catch (error) {
            errors.push(error instanceof Error ? error.message : 'Invalid KV bindings.');
          }
          try {
            planVectorizeBindings(configJson.vectorize as Parameters<typeof planVectorizeBindings>[0], sourceBindings?.vectorize);
          } catch (error) {
            errors.push(error instanceof Error ? error.message : 'Invalid Vectorize bindings.');
          }
        }
      } catch (err) {
        raiseCliError({
          code: 'deploy_config_evaluation_failed',
          message: `Failed to fully evaluate flarebase.config.ts: ${(err as Error).message}`,
          hint: 'Install missing config dependencies or fix runtime errors before deploy.',
        });
      }
    }

    let adminResolution: { enabled: boolean; explicitVarValue: 'true' | 'false' | undefined };
    try {
      adminResolution = resolveDeployAdminEnabled(options, process.env, releaseVars, configJson);
    } catch (err) {
      if (isCliStructuredError(err)) throw err;
      raiseCliError({
        code: 'deploy_invalid_admin_flag',
        message: err instanceof Error ? err.message : String(err),
        hint: 'Set FLAREBASE_ADMIN_ENABLED to true/false or use --disable-admin / --enable-admin.',
      });
    }
    const { FLAREBASE_ADMIN_ENABLED: _strippedAdminVar, ...secretReleaseVars } = releaseVars;

    warnings.push(...collectAuthEnvWarnings(secretReleaseVars));

    for (const w of warnings) {
      if (isJson()) console.error(chalk.yellow('⚠'), w);
      else console.log(chalk.yellow('⚠'), w);
    }

    if (!isJson()) {
      for (const e of errors) console.log(chalk.red('✗'), e);
    }
    if (errors.length > 0) {
      raiseCliError({
        code: 'deploy_config_invalid',
        message: `${errors.length} config error(s) found. Fix them before deploying.`,
        hint: 'Docs: https://github.com/eslizn/flarebase/blob/master/docs/docs/getting-started/configuration.md',
        details: {
          errors,
        },
      });
    }

    const cloudflareEmailBinding = resolveCloudflareEmailBinding(configJson);
    const selfDestructCfg = configJson?.selfDestruct as { enabled?: boolean } | undefined;
    const storeCfCredentials = selfDestructCfg?.enabled === true
      || process.env.FLAREBASE_STORE_CF_TOKEN === '1';

    // ─── Schema Destructive Change Detection ───
    let currentSnapshot: ReturnType<typeof buildSnapshot> | null = null;
    let hasSchemaSnapshot = false;
    if (configJson) {
      try {
        currentSnapshot = buildSnapshot(resolveDatabaseTables(configJson as FlareBaseConfig));
        const savedSnapshot = loadSnapshot(projectDir);
        hasSchemaSnapshot = savedSnapshot !== null;
        if (savedSnapshot?.version === 4 && !tableStorageMigrationOrder) {
          throw new Error('Restore .flarebase/table-storage-migrations.json for this mixed deployment before publishing.');
        }

        if (savedSnapshot) {
          const changes = filterAutoPassChanges(
            detectDestructiveChanges(savedSnapshot, currentSnapshot),
            savedSnapshot,
            currentSnapshot,
          );
          if (changes.length > 0) handleDestructiveChanges(changes);
        }
      } catch (err) {
        if (isCliStructuredError(err)) throw err;
        raiseCliError({
          code: 'deploy_schema_detection_failed',
          message: `Schema change detection failed: ${err instanceof Error ? err.message : String(err)}`,
          hint: 'Restore the last valid primary DB schema lock. Old namespace locks are not migrated; use a clean project for a fresh deployment.',
        });
      }
    }

    if (
      !isDryRun
      && adminResolution.enabled
      && configJson?.release === true
      && !bootstrapAdminEmail
    ) {
      if (isTTY && !isJson() && !isNonInteractive()) {
        bootstrapAdminEmail = normalizeAdminEmail(await promptValue('Bootstrap admin email: ', false, {
          field: 'bootstrapAdminEmail',
          hint: 'Rerun with --bootstrap-admin-email <email>.',
          message: 'A bootstrap admin email is required for release deployments.',
        }));
      } else {
        raiseNeedsInput({
          code: 'bootstrap_admin_email_required',
          field: 'bootstrapAdminEmail',
          message: 'A bootstrap admin email is required for release deployments.',
          hint: 'Provide --bootstrap-admin-email <email> when running non-interactively.',
        });
      }
    }
    if (bootstrapAdminEmail) {
      validateAdminEmail(bootstrapAdminEmail);
    }

    // TODO(future): Additional validations
    // - references validation against defined tables
    // - origin: '*' + credentials: true conflict (M10)
    // Note: wildcard CORS in release mode is warned about in validateConfig().

    if (options.dryRun) {
      const dryRunBundle = createDeployAppBundle(
        projectDir,
        join('.flarebase', 'targets', 'deploy-app-dry-run'),
        configEvaluationEnv,
        tableStorageMigrationOrder?.tags,
        adminResolution.enabled,
      );
      const functionsCount = dryRunBundle.functions.length;
      if (!isQuiet() && existsSync(functionsDir) && functionsCount === 0) {
        console.log(chalk.yellow('⚠'), 'functions/ directory exists but no .ts files found.');
      }

      if (isJson()) {
        const result: Record<string, unknown> = {
          status: 'dry-run',
          config: basename(configPath),
          functions: functionsCount,
          warnings: warnings.length,
          errors: 0,
          bundleDir: dryRunBundle.outputDir,
          frontend: dryRunBundle.frontend,
          admin: { enabled: adminResolution.enabled },
        };
        if (hasSchemaSnapshot || currentSnapshot) result.schemaSnapshot = true;
        console.log(JSON.stringify(result));
        return;
      }

      console.log();
      console.log(chalk.blue('─── Dry Run: Deploy Preview ───'));
      console.log();
      console.log(chalk.green('✓'), `Config: ${basename(configPath)}`);
      if (functionsCount > 0) {
        console.log(chalk.green('✓'), `Functions validated: ${functionsCount} file(s)`);
      }
      console.log(chalk.green('✓'), `Deploy bundle: ${dryRunBundle.outputDir}`);
      console.log(
        chalk.green('✓'),
        dryRunBundle.frontend.enabled
          ? `Frontend bundle: enabled at ${dryRunBundle.frontend.mountPath ?? '/'}`
          : 'Frontend bundle: disabled',
      );
      console.log(
        chalk.green('✓'),
        adminResolution.enabled
          ? 'Admin dashboard: enabled'
          : 'Admin dashboard: disabled',
      );
      if (warnings.length > 0) {
        console.log(chalk.yellow('⚠'), `Warnings: ${warnings.length}`);
      }
      if (hasSchemaSnapshot) {
        console.log(chalk.green('✓'), 'Schema snapshot: checked');
      } else if (currentSnapshot) {
        console.log(chalk.green('✓'), 'Schema snapshot: would be created on first deploy');
      }

      if (Object.keys(secretReleaseVars).length > 0) {
        console.log(chalk.green('✓'), `Explicit runtime values: ${Object.keys(secretReleaseVars).length}`);
      }

      console.log();
      console.log(chalk.dim('  Run without --dry-run to deploy.'));
      return;
    }

    // ─── Cloudflare Authentication Gate ───
    const cfAuth = await ensureCloudflareAuth(projectDir, isTTY);
    assertCloudflareAccountContinuity(
      storedPreviousManifest,
      cfAuth.accountId,
    );
    ensureWranglerToml(projectDir, cfAuth.accountId);
    assertWorkerIdentityContinuity(
      storedPreviousManifest,
      resolveWorkerNameFromProject(projectDir),
    );
    runProjectPostScaffoldHook(projectDir);
    const deployBundle = createDeployAppBundle(
      projectDir,
      join('.flarebase', 'targets', 'deploy-app'),
      configEvaluationEnv,
      tableStorageMigrationOrder?.tags,
      adminResolution.enabled,
    );
    const functions = deployBundle.functions;
    if (existsSync(functionsDir) && functions.length === 0) {
      console.log(chalk.yellow('⚠'), 'functions/ directory exists but no .ts files found.');
    }
    const deployRuntimeDir = deployBundle.outputDir;
    const deployWranglerPath = join(deployRuntimeDir, 'wrangler.toml');
    const previousManifest = readCloudflareDeployManifest(projectDir);
    assertCloudflareAccountContinuity(previousManifest, cfAuth.accountId);
    const currentWorkerName = resolveWorkerNameFromProject(projectDir);
    assertWorkerIdentityContinuity(
      previousManifest,
      currentWorkerName,
    );
    const primaryTarget = { accountId: cfAuth.accountId, workerName: currentWorkerName };
    resolveCompletedPrimaryD1(previousManifest, primaryTarget);
    const stagedBindings = await assertLeanCoreWranglerStorage(deployWranglerPath, primaryTarget);
    const kvPlan = planKvBindings(configJson?.kv as Parameters<typeof planKvBindings>[0], stagedBindings.kv);
    const vectorizePlan = planVectorizeBindings(
      configJson?.vectorize as Parameters<typeof planVectorizeBindings>[0], stagedBindings.vectorize,
    );
    const workerToken = resolveApiToken().token;
    const deployment = bindCloudflareDeploy({
      accountId: primaryTarget.accountId,
      apiToken: workerToken,
      resourceConfig: { cwd: projectDir, configPath: deployWranglerPath },
    });
    const workers = deployment.worker;
    const ownedWorker = await ensureWorkerOwnership(projectDir, primaryTarget, previousManifest, workerToken);
    const checkWorker = async () => {
      const verified = await workers.verify(ownedWorker);
      if (!verified) throw new Error('Worker ownership could not be verified.');
      return !!previousManifest || verified.deployed;
    };
    const hasStagedManagedDos = hasStagedManagedDoMigrations(deployWranglerPath);
    let workerAlreadyDeployed = ownedWorker.deployed;
    if (workerAlreadyDeployed && (currentSnapshot?.version === 4 || hasStagedManagedDos || tableStorageMigrationOrder)) {
      const publishedTag = tableStorageMigrationOrder
        ? await readPublishedWorkerMigrationTag(primaryTarget.accountId, currentWorkerName, workerToken)
        : await readPublishedWorkerMigrationTagOptional(primaryTarget.accountId, currentWorkerName, workerToken);
      if (publishedTag !== null) {
        verifyStagedMigrationBase(deployWranglerPath, publishedTag);
      }
    }
    const listOwnedWorkerSecrets = () => workers.listSecretNames();
    if (workerAlreadyDeployed) {
      try {
        const remoteSecretNames = listOwnedWorkerSecrets();
        assertNoReservedRemoteWorkerSecrets(remoteSecretNames);
        assertNoDeployOnlyRemoteWorkerSecrets(remoteSecretNames, storeCfCredentials);
      } catch (error) {
        raiseCliError({
          code: 'deploy_reserved_remote_secret',
          message: error instanceof Error ? error.message : 'Reserved remote Worker secret detected.',
          hint: 'Inspect `npm run flarebase -- secret list`, verify the Worker identity, and run the exact `npm run flarebase -- secret delete <name>` commands shown before retrying.',
        });
      }
    }
    console.log();

    if (functions.length > 0) {
      console.log(
        chalk.green('✓'),
        `Bundled ${functions.length} function(s):`,
        functions.map((f) => chalk.cyan(f.name)).join(', '),
      );
    } else {
      console.log(
        chalk.green('✓'),
        'Bundled 0 user function(s) — plugin functions remain available',
      );
    }

    // ─── Cron Schedule Extraction ───
    // Use the cron inventory from the same config and functions staged for this Worker.
    const cronSchedules = [...deployBundle.schedules.crons];

    // ─── Cloudflare Resource Provisioning ───
    const provisionedBindings: ProvisionedBinding[] = [];
    let ownedKv: ReturnType<typeof provisionKvNamespaces> = [];
    let ownedVectorize: Awaited<ReturnType<typeof provisionVectorizeOwnership>> = [];
    let ownedR2: Awaited<ReturnType<typeof provisionR2Ownership>> = [];
    const manifestResources: CloudflareResourceRecord[] = [];
    const rateLimitBindings = resolveRateLimitBindings(configJson ?? undefined);
    let tempWranglerPath: string | null = null;
    let tempDeploySecretsPath: string | null = null;
    let disposeTempDeploySecretCleanup: (() => void) | null = null;
    let turnstileSecret: string | undefined;
    let turnstileProvision: TurnstileProvisionResult | null = null;
    let turnstileDeployLease: DeployLease | null = null;
    const renewManagedTurnstileLease = async () => {
      if (!turnstileDeployLease) {
        throw new Error('Managed Turnstile mutation requires an active remote deploy lease.');
      }
      const apiToken = process.env.CLOUDFLARE_API_TOKEN;
      if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN is required to renew the deploy lease.');
      await checkWorker();
      turnstileDeployLease = await bindCloudflareDeploy({ accountId: primaryTarget.accountId, apiToken })
        .captchaLease.renew(turnstileDeployLease);
    };
    const releaseManagedTurnstileLease = async () => {
      if (!turnstileDeployLease) return;
      const lease = turnstileDeployLease;
      const apiToken = process.env.CLOUDFLARE_API_TOKEN;
      if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN disappeared before deploy-lease release.');
      await bindCloudflareDeploy({ accountId: primaryTarget.accountId, apiToken }).captchaLease.release(lease);
      if (turnstileDeployLease === lease) turnstileDeployLease = null;
    };
    const provisionSpinner = spin('Provisioning Cloudflare resources...');
    const wranglerPath = deployWranglerPath;

    // A Worker that already received code cannot be recovered onto newly created
    // data resources if its pending ownership records were lost.
    const requireRecorded = workerAlreadyDeployed && !previousManifest;
    const turnstileTarget = { ...primaryTarget, workerId: ownedWorker.id };
    const turnstileOwnership = openTurnstileOwnership(
      projectDir, turnstileTarget, previousManifest, configJson?.captcha === true, requireRecorded,
    );
    try {
      const primaryD1 = provisionPrimaryD1(projectDir, primaryTarget, previousManifest, undefined, deployWranglerPath, requireRecorded);
      provisionedBindings.push({
        type: 'd1_database', binding: 'DB', name: 'primary',
        id: primaryD1.id, resourceName: primaryD1.metadata.resourceName,
        managed: true, source: 'created',
      });
      ownedKv = provisionKvNamespaces(kvPlan, projectDir, primaryTarget, previousManifest, undefined, deployWranglerPath, requireRecorded);
      provisionedBindings.push(...ownedKv.map(record => ({
        type: record.type, binding: record.binding, name: record.name, id: record.id,
        resourceName: record.metadata.resourceName, managed: true, source: 'created' as const,
      })));
      ownedVectorize = await provisionVectorizeOwnership(
        projectDir, primaryTarget, vectorizePlan, previousManifest, () => resolveApiToken().token, requireRecorded,
      );
      provisionedBindings.push(...ownedVectorize);
      ownedR2 = await provisionR2Ownership(
        projectDir, primaryTarget, stagedBindings.r2, previousManifest, () => resolveApiToken().token, requireRecorded,
      );
      manifestResources.push(primaryD1, ...ownedKv, ...ownedVectorize, ...ownedR2);

      // Generate temp wrangler.toml with bindings + cron triggers
      if (
        existsSync(wranglerPath) &&
        (
          provisionedBindings.length > 0
          || cronSchedules.length > 0
          || rateLimitBindings.length > 0
          || adminResolution.explicitVarValue !== undefined
          || !adminResolution.enabled
        )
      ) {
        tempWranglerPath = generateTempWranglerToml(
          wranglerPath,
          {
            bindings: provisionedBindings,
            triggerMode: 'replace',
            managedCrons: cronSchedules,
            rateLimitBindings,
            sendEmailBinding: cloudflareEmailBinding,
            runtimeMode: 'cloudflare',
            ...(adminResolution.explicitVarValue
              ? { extraVars: { FLAREBASE_ADMIN_ENABLED: adminResolution.explicitVarValue } }
              : {}),
            includeManagedAssets: adminResolution.enabled || Boolean(configJson?.frontend),
            requiredCompatibilityFlags: RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS,
          },
        );
      }
      if (!tempWranglerPath) throw new Error('Missing Wrangler config for the verified primary DB.');
      try {
        await assertLeanCoreWranglerStorage(tempWranglerPath, {
          ...primaryTarget, id: primaryD1.id, databaseName: primaryD1.metadata.resourceName,
          kv: [...ownedKv, ...kvPlan.external],
          vectorize: [...ownedVectorize.map(record => ({ binding: record.binding, indexName: record.id })), ...vectorizePlan.external],
          r2: ownedR2.map(record => ({ binding: record.binding, name: record.id, jurisdiction: record.metadata.jurisdiction })),
        });
      } catch (error) {
        unlinkSync(tempWranglerPath);
        throw error;
      }
      console.log(chalk.green('✓'), `Generated temp wrangler.toml with ${provisionedBindings.length} resource binding(s)`);

      provisionSpinner.succeed('Cloudflare resources provisioned');
    } catch (err) {
      provisionSpinner.fail('Cloudflare resource provisioning failed');
      throw err;
    }

    // ─── Turnstile Auto-Provisioning ───
    if (configJson) {
      const captchaCfg = configJson.captcha as
        | boolean
        | { siteKey: string; secretKey?: string; hostnames?: string[] }
        | undefined;
      if (captchaCfg) {
        try {
          if (captchaCfg === true) {
            const primaryDb = provisionedBindings.find((binding) =>
              binding.type === 'd1_database' && binding.binding === 'DB',
            );
            const apiToken = process.env.CLOUDFLARE_API_TOKEN;
            if (!primaryDb || !apiToken) {
              throw new Error(
                'Managed CAPTCHA requires the provisioned DB and a '
                + 'CLOUDFLARE_API_TOKEN with D1 Write plus Turnstile Edit permissions.',
              );
            }
            turnstileDeployLease = await bindCloudflareDeploy({ accountId: cfAuth.accountId, apiToken })
              .captchaLease.acquire(primaryDb.id);
            // The pre-provisioning lookup may be stale after waiting for the
            // distributed lease. Re-read remote authority while holding it so
            // first-deploy secret preparation cannot overwrite a deploy that
            // completed immediately before this owner acquired the lease.
            workerAlreadyDeployed = await checkWorker();
          }
          turnstileProvision = await provisionTurnstile(
            captchaCfg,
            configJson,
            turnstileOwnership,
            renewManagedTurnstileLease,
            secretReleaseVars.TURNSTILE_SECRET,
          );
          if (!turnstileProvision) {
            throw new Error('CAPTCHA runtime configuration could not be provisioned.');
          }
          if (turnstileDeployLease) {
            const apiToken = process.env.CLOUDFLARE_API_TOKEN;
            if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN is required to renew the deploy lease.');
            turnstileDeployLease = await bindCloudflareDeploy({ accountId: primaryTarget.accountId, apiToken })
              .captchaLease.renew(turnstileDeployLease);
          }

          // The site key and exact hostname allowlist are public runtime vars;
          // the paired secret is synchronized as a Workers secret below.
          const targetToml = tempWranglerPath ?? deployWranglerPath;
          injectCaptchaSiteKey(
            targetToml,
            turnstileProvision.siteKey,
            turnstileProvision.hostnames,
          );
          turnstileSecret = turnstileProvision.secretKey;
        } catch (err) {
          try {
            await releaseManagedTurnstileLease();
          } catch {
            // The bounded remote lease expires after a crashed/failed deploy.
          }
          raiseCliError({
            code: 'captcha_provision_failed',
            message: `CAPTCHA provisioning failed: ${(err as Error).message}`,
            hint: 'Deployment was aborted before publishing. Configure 1-10 exact '
              + 'hostnames and valid Turnstile credentials, then retry.',
          });
        }

        if (turnstileProvision.ownership) {
          manifestResources.push(turnstileManifestRecord(turnstileProvision.ownership, turnstileProvision.hostnames));
        }
        console.log();
      }
    }

    // ─── Atomic version-bound secret preparation ───
    // Wrangler's --secrets-file binds secret updates to the same Worker version
    // as the public config/code upload. This prevents both first-deploy gaps and
    // redeploy windows where a new Turnstile site key is paired with an old
    // secret (or the old Worker suddenly receives a rotated secret).
    try {
      workerAlreadyDeployed = await checkWorker();
      tempDeploySecretsPath = prepareAtomicDeploySecrets(
        projectDir,
        cfAuth.accountId,
        workerAlreadyDeployed,
        { storeCfCredentials, turnstileSecret, envVars: secretReleaseVars, remoteSecretNames: workerAlreadyDeployed ? listOwnedWorkerSecrets() : undefined },
      );
      if (tempDeploySecretsPath) {
        disposeTempDeploySecretCleanup = registerDeploySecretCleanup(tempDeploySecretsPath);
      }
    } catch (err) {
      try {
        await releaseManagedTurnstileLease();
      } catch {
        // Expiry is the crash-safe fallback.
      }
      raiseCliError({
        code: 'deploy_secret_prepare_failed',
        message: `Secret preparation failed before deploy: ${(err as Error).message}`,
        hint: 'Aborted before publishing — the previous live version is unchanged. '
          + 'Fix Cloudflare auth/secrets and re-run `npm run flarebase -- deploy`.',
      });
    }

    // ─── Deploy ───
    if (tempWranglerPath) {
      console.log(chalk.dim(`  Using generated config: ${tempWranglerPath}`));
    }
    if (tempDeploySecretsPath) {
      console.log(chalk.dim('  Applying runtime secrets atomically with the Worker version'));
    }
    if (!isQuiet()) console.log(chalk.dim('  Running wrangler deploy...'));

    // Await Wrangler before verifying the deployed runtime
    let deployExitCode: number;
    let deployOutput: string;
    try {
      // Wrangler uploads by name, so re-check the reserved ID immediately before spawning it.
      await checkWorker();
      if (currentSnapshot?.version === 4 || hasStagedManagedDos || tableStorageMigrationOrder) {
        if (!tempWranglerPath) throw new Error('Missing staged Wrangler configuration for managed Durable Objects.');
        persistTableStorageMigrationOrder(projectDir, { ...primaryTarget, workerId: ownedWorker.id }, tempWranglerPath);
      }
      ({ code: deployExitCode, output: deployOutput } = await deployment.publish({
        cwd: deployRuntimeDir,
        configPath: tempWranglerPath ?? undefined,
        secretsPath: tempDeploySecretsPath ?? undefined,
      }, {
        stdout: text => { process.stdout.write(text); },
        stderr: text => { process.stderr.write(text); },
      }));
      if (tempWranglerPath) {
        try {
          unlinkSync(tempWranglerPath);
        } catch {
          // The staged config may already have been removed.
        }
        console.log(chalk.dim('  Cleaned up temp wrangler.toml'));
      }
      if (tempDeploySecretsPath) {
        disposeTempDeploySecretCleanup?.();
        console.log(chalk.dim('  Removed temporary deploy secrets file'));
      }
    } catch (err) {
      disposeTempDeploySecretCleanup?.();
      if (tempWranglerPath && existsSync(tempWranglerPath)) unlinkSync(tempWranglerPath);
      try {
        await releaseManagedTurnstileLease();
      } catch {
        // Expiry is the crash-safe fallback.
      }
      raiseCliError({
        code: 'deploy_spawn_failed',
        message: `Deploy failed to start: ${(err as Error).message}`,
        hint: 'Check your Wrangler installation and Cloudflare authentication, then retry.',
      });
    }

    if (deployExitCode !== 0) {
      // Provide resource-specific hints when the final deploy step fails
      // Strip ANSI escape codes before matching error patterns
      const outputLower = deployOutput.replace(ANSI_ESCAPE_REGEX, '').toLowerCase();
      let deployHint = `Check Cloudflare auth (${wranglerHint(['wrangler', 'whoami'])}), inspect verbose deploy output (${wranglerHint(['wrangler', 'deploy', '--verbose'])}), or re-login (${wranglerHint(['wrangler', 'login'])}).`;
      if (outputLower.includes('please enable r2') || outputLower.includes('code: 10042')) {
        deployHint = `R2 is not enabled on your Cloudflare account. Enable it at: Cloudflare Dashboard → R2 Object Storage → Get Started. Or remove 'storage' from flarebase.config.ts if not needed.`;
      } else if (outputLower.includes('authentication error') || outputLower.includes('code: 10000')) {
        deployHint = `Authentication failed. Try: ${wranglerHint(['wrangler', 'login'])} to refresh your credentials.`;
      } else if (outputLower.includes('new_sqlite_classes') || outputLower.includes('code: 10097')) {
        deployHint = `Durable Objects migration error: Free plan requires all DO classes to use 'new_sqlite_classes' instead of 'new_classes' in wrangler.toml migrations. Update your [[migrations]] section or upgrade to a paid Workers plan.`;
      } else if (outputLower.includes('quota') || outputLower.includes('exceeded')) {
        deployHint = `You may have reached a resource limit on your Cloudflare plan. Check: Cloudflare Dashboard → Workers & Pages → Plans.`;
      }
      try {
        await releaseManagedTurnstileLease();
      } catch {
        // Expiry is the crash-safe fallback.
      }
      raiseCliError({
        code: 'deploy_failed',
        message: `Deploy failed with exit code: ${deployExitCode}`,
        hint: deployHint,
        details: {
          exitCode: deployExitCode,
        },
      }, deployExitCode);
    }

    try {
      const deployedIdentity = await workers.verify(ownedWorker);
      if (!deployedIdentity?.deployed) {
        throw new Error('Cloudflare has not confirmed a deployment on the recorded Worker ID; keep the pending ownership record.');
      }
    } catch (error) {
      try {
        await releaseManagedTurnstileLease();
      } catch {
        // The lease expires if releasing it is not possible.
      }
      throw error;
    }

    try {
      if (turnstileDeployLease) {
        // Assert ownership immediately after Wrangler returns. The process may
        // have been suspended beyond the bounded lease while the child deploy
        // completed; a lost owner must leave the safe staged union untouched.
        await renewManagedTurnstileLease();
      }
      await finalizeTurnstileProvision(
        turnstileProvision,
        cfAuth.accountId,
        extractWorkerVersionIdFromWranglerDeployOutput(deployOutput),
        turnstileDeployLease ? renewManagedTurnstileLease : undefined,
      );
      await releaseManagedTurnstileLease();
    } catch (err) {
      try {
        await releaseManagedTurnstileLease();
      } catch {
        // The original finalization/lease error is more actionable; expiry is bounded.
      }
      raiseCliError({
        code: 'captcha_hostname_finalize_failed',
        message: `Worker deploy succeeded, but managed CAPTCHA finalization failed: ${(err as Error).message}`,
        hint: 'The staged old∪new hostname union was left safe. Resolve the live Worker version or D1/Turnstile API access, then rerun deploy.',
      });
    }

    const deployedWorkerUrl = resolveDeployedWorkerUrl(projectDir, deployOutput);
    const persistedManifestResources = dedupeManifestResources([
      ...(previousManifest?.resources ?? []),
      ...manifestResources,
    ]);
    const completedManifest: CloudflareDeployManifest = {
      version: 2,
      deployedAt: new Date().toISOString(),
      accountId: cfAuth.accountId,
      worker: {
        name: ownedWorker.name,
        url: deployedWorkerUrl,
        ownership: toWorkerOwnership(ownedWorker),
      },
      resources: persistedManifestResources,
    };
    const deployManifestPath = writeCloudflareDeployManifest(projectDir, completedManifest);
    finalizeWorkerOwnership(projectDir, primaryTarget, ownedWorker);
    finalizePrimaryD1Ownership(projectDir, primaryTarget);
    finalizeKvOwnership(projectDir, primaryTarget, ownedKv);
    finalizeVectorizeOwnership(projectDir, primaryTarget, ownedVectorize);
    finalizeR2Ownership(projectDir, primaryTarget, ownedR2);
    finalizeTurnstileOwnership(projectDir, turnstileTarget, turnstileProvision?.ownership);
    if (!isJson()) {
      console.log(chalk.dim(`  Saved deploy manifest: ${deployManifestPath}`));
    }

    // Store deploy manifest in KV for runtime self-destruct
    storeManifestInKv(completedManifest, deployment.kv.writeOwnershipManifest);

    // A custom domain is verified against the authenticated account for this
    // request. The manifest retains its separate workers.dev identity authority.
    const postDeployUrl = bootstrapAdminOrigin
      ? await verifyBootstrapAdminDomain(bootstrapAdminOrigin, cfAuth.accountId, currentWorkerName, resolveApiToken().token)
      : deployedWorkerUrl;
    if (adminResolution.enabled) {
      assertReleasePostDeployWorkerUrl(configJson, postDeployUrl);
    }

    let bootstrapAdminResult: EnsureBootstrapAdminResult | null = null;
    if (adminResolution.enabled && configJson?.release === true && postDeployUrl) {
      const serviceKey = resolveOptionalServiceKey({});
      if (!serviceKey) {
        raiseCliError({
          code: 'bootstrap_admin_service_key_missing',
          message: 'Deploy succeeded, but no Service Key was available for bootstrap admin setup.',
          hint: 'Check .flarebase/secrets.json or set FLAREBASE_SERVICE_KEY, then run `npm run flarebase -- admin bootstrap --url <worker-url>`.',
        });
      }

      if (!isQuiet()) {
        console.log(chalk.dim('  Ensuring bootstrap admin...'));
      }

      bootstrapAdminResult = await ensureBootstrapAdmin({
        url: postDeployUrl,
        serviceKey,
        email: bootstrapAdminEmail,
        passwordFile: options.bootstrapAdminPasswordFile,
        passwordStdin: options.bootstrapAdminPasswordStdin,
        emailPromptHint: 'Rerun with --bootstrap-admin-email <email>.',
        emailRequiredMessage: 'A bootstrap admin email is required for release deployments.',
        passwordPromptHint: 'Use --bootstrap-admin-password-file <path> or pipe the password with --bootstrap-admin-password-stdin in CI/CD.',
        passwordRequiredMessage: 'A bootstrap admin password is required to create the first admin account.',
      });
    }

    const deployedAdminUrl = adminResolution.enabled && postDeployUrl
      ? await resolveAdminUrlFromRuntime(postDeployUrl)
      : null;

    // ─── Post-deploy: Success ───
    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        url: postDeployUrl,
        admin: { enabled: adminResolution.enabled },
        adminUrl: deployedAdminUrl,
        ...(bootstrapAdminResult ? { bootstrapAdmin: bootstrapAdminResult.status } : {}),
      }));
    } else {
      console.log();
      console.log(chalk.green('✅ Deployed successfully!'));

      // Show deployed URL summary
      if (postDeployUrl) {
        console.log();
        console.log(chalk.dim(`  API:   ${postDeployUrl}/api/...`));
        if (!adminResolution.enabled) {
          console.log(chalk.dim('  Admin: disabled'));
        } else if (deployedAdminUrl) {
          console.log(chalk.dim(`  Admin: ${deployedAdminUrl}`));
        } else {
          console.log(chalk.dim('  Admin: not deployed'));
        }
      } else if (!adminResolution.enabled) {
        console.log();
        console.log(chalk.dim('  Admin: disabled'));
      }

      if (bootstrapAdminResult?.status === 'created') {
        console.log(chalk.green('✓'), `Bootstrap admin created for ${bootstrapAdminResult.admin.email}`);
      } else if (bootstrapAdminResult?.status === 'already-configured') {
        console.log(chalk.green('✓'), `Bootstrap admin already configured for ${bootstrapAdminResult.admin.email}`);
      } else if (bootstrapAdminResult?.status === 'skipped-existing') {
        const knownAdmins = bootstrapAdminResult.admins.map((admin) => admin.email).join(', ');
        console.log(chalk.yellow('⚠'), 'Admin bootstrap skipped because admin accounts already exist.');
        console.log(chalk.dim(`  Existing admins: ${knownAdmins}`));
        if (bootstrapAdminResult.requestedEmail) {
          console.log(chalk.dim(`  Requested bootstrap email: ${bootstrapAdminResult.requestedEmail}`));
        }
        console.log(chalk.dim('  Add or rotate admins from the dashboard settings or with `npm run flarebase -- admin bootstrap`/admin APIs instead of reusing deploy bootstrap.'));
      }
    }

    // Save schema snapshot on successful deploy
    if (currentSnapshot) {
      try {
        saveSnapshot(projectDir, currentSnapshot);
        console.log(chalk.dim('  Schema snapshot updated (flarebase-schema.lock.json)'));
      } catch (err) {
        console.warn(
          chalk.yellow('⚠ Failed to save schema snapshot:'),
          err instanceof Error ? err.message : err,
        );
        console.warn(chalk.yellow('  Next deploy may not detect destructive changes correctly.'));
      }
    }
  });

// ─── Version-bound deploy secrets ───

function readPersistedSecretsFile(path: string): Record<string, string> {
  const pathStats = lstatSync(path);
  if (pathStats.isSymbolicLink() || !pathStats.isFile()) {
    throw new Error('.flarebase/secrets.json must be a regular file and must not be a symbolic link.');
  }
  if (pathStats.size > PERSISTED_SECRETS_MAX_BYTES) {
    throw new Error('.flarebase/secrets.json exceeds the 64 KiB safety limit.');
  }

  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fd: number | null = null;
  let raw = '';
  try {
    fd = openSync(path, fsConstants.O_RDONLY | noFollow);
    const openedStats = fstatSync(fd);
    if (
      !openedStats.isFile()
      || openedStats.dev !== pathStats.dev
      || openedStats.ino !== pathStats.ino
      || openedStats.size > PERSISTED_SECRETS_MAX_BYTES
    ) {
      throw new Error('.flarebase/secrets.json changed while it was being validated.');
    }
    fchmodSync(fd, 0o600);
    raw = readFileSync(fd, 'utf-8');
    if (Buffer.byteLength(raw, 'utf-8') > PERSISTED_SECRETS_MAX_BYTES) {
      throw new Error('.flarebase/secrets.json exceeds the 64 KiB safety limit.');
    }
    // Enforce the private mode after the read too, including no-change deploys.
    fchmodSync(fd, 0o600);
  } finally {
    if (fd !== null) {
      try {
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Cannot prepare deployment with invalid .flarebase/secrets.json JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('.flarebase/secrets.json must contain one JSON object of string values.');
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > PERSISTED_SECRETS_MAX_ENTRIES) {
    throw new Error('.flarebase/secrets.json contains too many entries.');
  }
  const secrets: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || typeof value !== 'string') {
      throw new Error('.flarebase/secrets.json must use bounded environment-style names and string values only.');
    }
    if (Buffer.byteLength(value, 'utf-8') > PERSISTED_SECRET_VALUE_MAX_BYTES) {
      throw new Error(`.flarebase/secrets.json value for ${name} exceeds the safety limit.`);
    }
    secrets[name] = value;
  }
  return secrets;
}

function writePersistedSecretsFile(path: string, secrets: Record<string, string>): void {
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    writeFileSync(fd, JSON.stringify(secrets, null, 2), 'utf-8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tempPath, path);
    chmodSync(path, 0o600);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file may already have been renamed or never created.
    }
    throw error;
  }
}

function isReusableManagedSecret(value: unknown, alreadyUsed: Set<string>): value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) return false;
  const normalized = value.toLowerCase();
  if (/^0{64}$/.test(normalized)) return false;
  if (new Set(normalized).size < 8) return false;
  return !alreadyUsed.has(normalized);
}

function generateIndependentManagedSecret(alreadyUsed: Set<string>): string {
  let candidate = '';
  do {
    candidate = randomBytes(32).toString('hex');
  } while (!isReusableManagedSecret(candidate, alreadyUsed));
  return candidate;
}

/**
 * Build a short-lived Wrangler --secrets-file. Wrangler applies this file to
 * the exact version uploaded by `wrangler deploy`, so code/public vars and
 * rotated credentials become visible together. Omitted secrets are retained
 * by Wrangler, which lets existing deployments keep secrets whose plaintext is
 * intentionally unavailable to the CLI.
 */
function prepareAtomicDeploySecrets(
  projectDir: string,
  accountId: string,
  workerAlreadyDeployed: boolean,
  options: {
    storeCfCredentials: boolean;
    turnstileSecret?: string;
    envVars?: Record<string, string>;
    /** Internal test seam; production always queries Wrangler. */
    remoteSecretNames?: Set<string>;
  },
): string | null {
  const vars = { ...options.envVars };
  assertNoReservedReleaseSecretVars(vars);
  const secretNames = workerAlreadyDeployed
    ? (options.remoteSecretNames ?? listWranglerSecretNames(projectDir))
    : new Set<string>();
  assertNoReservedRemoteWorkerSecrets(secretNames);
  assertNoDeployOnlyRemoteWorkerSecrets(secretNames, options.storeCfCredentials);

  // SERVICE_KEY is CLI-owned. Runtime trust mode is a non-secret Wrangler var.
  delete vars['SERVICE_KEY'];
  delete vars['FLAREBASE_RUNTIME_MODE'];

  const flarebaseDir = join(projectDir, '.flarebase');
  const secretsJsonPath = join(flarebaseDir, 'secrets.json');
  if (!existsSync(flarebaseDir)) mkdirSync(flarebaseDir, { recursive: true });
  scavengeStaleDeploySecrets(flarebaseDir);

  let persistedSecrets: Record<string, string> = {};
  if (existsSync(secretsJsonPath)) {
    persistedSecrets = readPersistedSecretsFile(secretsJsonPath);
  }

  let persistedSecretsChanged = false;
  const generatedAt = new Date().toISOString();
  const usedManagedSecrets = new Set<string>();
  const ensureManagedSecret = (name: typeof MANAGED_SECRET_NAMES[number]) => {
    const persisted = persistedSecrets[name];
    const hasReusablePersisted = isReusableManagedSecret(persisted, usedManagedSecrets);
    const remoteAlreadyHasSecret = secretNames.has(name);
    const explicitVersionSecret = typeof vars[name] === 'string' && vars[name].length > 0;

    if (remoteAlreadyHasSecret && !explicitVersionSecret && !hasReusablePersisted) {
      throw new Error(
        `Cannot safely deploy over existing remote ${name}: .flarebase/secrets.json does not contain its valid authoritative local value. `
        + 'Restore the private secrets file from the deployment backup, or use an explicit credential rotation/recovery flow before publishing. '
        + 'FlareBase will not invent a different local value while retaining an unknown live Worker secret.',
      );
    }

    if (remoteAlreadyHasSecret && !explicitVersionSecret && hasReusablePersisted) {
      usedManagedSecrets.add(persisted.toLowerCase());
      return;
    }

    // An explicit version-bound JWT secret is deployment authority and does
    // not need a second CLI-owned plaintext copy. SERVICE_KEY is stripped
    // above, so it always follows the local authority/recovery rule.
    if (explicitVersionSecret) return;

    const reusable = hasReusablePersisted
      ? persisted.toLowerCase()
      : generateIndependentManagedSecret(usedManagedSecrets);
    usedManagedSecrets.add(reusable);
    if (persisted !== reusable) {
      persistedSecrets[name] = reusable;
      persistedSecretsChanged = true;
    }
    if (!secretNames.has(name) && !vars[name]) vars[name] = reusable;
    if (name === 'SERVICE_KEY' && !persistedSecrets['SERVICE_KEY_CREATED_AT']) {
      persistedSecrets['SERVICE_KEY_CREATED_AT'] = generatedAt;
      persistedSecrets['SERVICE_KEY_UPDATED_AT'] = generatedAt;
      persistedSecretsChanged = true;
    }
  };

  for (const name of MANAGED_SECRET_NAMES) ensureManagedSecret(name);

  if (options.turnstileSecret) {
    vars['TURNSTILE_SECRET'] = options.turnstileSecret;
  }

  if (options.storeCfCredentials) {
    const explicitToken = process.env.FLAREBASE_SELF_DESTRUCT_CF_TOKEN
      || process.env.CLOUDFLARE_API_TOKEN;
    if (explicitToken) {
      if (!secretNames.has('CF_API_TOKEN')) vars['CF_API_TOKEN'] = explicitToken;
      if (!secretNames.has('CF_ACCOUNT_ID')) vars['CF_ACCOUNT_ID'] = accountId;
    } else if (!isQuiet()) {
      console.log(chalk.yellow('  ⚠ Self-management enabled but no explicit Cloudflare token provided.'));
      console.log(chalk.dim('    Set FLAREBASE_SELF_DESTRUCT_CF_TOKEN (or CLOUDFLARE_API_TOKEN) to a scoped token.'));
    }
  }

  // Strip plaintext copies written by legacy CLI versions.
  if (Object.prototype.hasOwnProperty.call(persistedSecrets, 'CF_API_TOKEN')) {
    delete persistedSecrets['CF_API_TOKEN'];
    persistedSecretsChanged = true;
  }
  if (persistedSecretsChanged) {
    writePersistedSecretsFile(secretsJsonPath, persistedSecrets);
  }

  const names = Object.keys(vars).sort();
  if (names.length === 0) return null;
  const secretsPath = join(
    flarebaseDir,
    `.deploy-secrets-${process.pid}-${randomBytes(6).toString('hex')}.json`,
  );
  writeFileSync(
    secretsPath,
    JSON.stringify(vars),
    { encoding: 'utf-8', mode: 0o600 },
  );
  chmodSync(secretsPath, 0o600);
  if (!isQuiet()) {
    console.log(chalk.green('✓'), `Prepared ${names.length} version-bound Worker secret(s)`);
  }
  return secretsPath;
}

function resolveReleaseSecretVars(
  envFile?: string,
  shellEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const vars = readExplicitEnvFile(envFile);
  // Never upload retired launcher metadata or undeclared process values.
  for (const key of parseCsvEnv(shellEnv.FLAREBASE_RUNTIME_ENV_ALLOWLIST)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && shellEnv[key]) vars[key] = shellEnv[key];
  }
  delete vars.FLAREBASE_DOCKER_DEPLOYMENT_ID;
  assertNoReservedReleaseSecretVars(vars);
  assertNoDeployOnlyReleaseSecretVars(vars);
  for (const key of Object.keys(vars)) {
    if (shellEnv[key]) vars[key] = shellEnv[key];
  }
  return vars;
}

function parseCsvEnv(value: string | undefined): string[] {
  return Array.from(
    new Set(
      (value ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
}

function normalizeAuthEnvSegment(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function getOAuthEnvKeys(provider: string): {
  clientId: string;
  clientSecret: string;
  issuer?: string;
  scopes?: string;
} {
  if (provider.startsWith('oidc:')) {
    const oidcName = normalizeAuthEnvSegment(provider.slice(5)) || 'CUSTOM';
    return {
      clientId: `FLAREBASE_OIDC_${oidcName}_CLIENT_ID`,
      clientSecret: `FLAREBASE_OIDC_${oidcName}_CLIENT_SECRET`,
      issuer: `FLAREBASE_OIDC_${oidcName}_ISSUER`,
      scopes: `FLAREBASE_OIDC_${oidcName}_SCOPES`,
    };
  }

  const providerName = normalizeAuthEnvSegment(provider) || 'CUSTOM';
  return {
    clientId: `FLAREBASE_OAUTH_${providerName}_CLIENT_ID`,
    clientSecret: `FLAREBASE_OAUTH_${providerName}_CLIENT_SECRET`,
  };
}

function collectAuthEnvWarnings(vars: Record<string, string>): string[] {
  const missing = parseCsvEnv(vars.FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS).flatMap((provider) => {
    const keys = getOAuthEnvKeys(provider);
    const required = { clientId: keys.clientId, clientSecret: keys.clientSecret, issuer: keys.issuer };
    const fields = Object.entries(required).filter(([, key]) => key && !vars[key]).map(([field]) => field);
    return fields.length > 0 ? [`${provider} (${fields.join(', ')})`] : [];
  });
  return missing.length > 0
    ? [`OAuth settings not supplied for ${missing.join('; ')}. Provide them through --env-file or ensure they exist in Workers Secrets.`]
    : [];
}

function storeManifestInKv(
  manifest: CloudflareDeployManifest,
  write: (namespaceId: string, serializedManifest: string) => void,
): void {
  // Find the internal KV namespace ID from manifest resources
  const kvResource = manifest.resources.find(
    (r) => isOwnedKv(r) && r.binding === 'KV',
  );
  if (!kvResource?.id) {
    if (!isQuiet()) {
      console.log(chalk.dim('  ⚠ KV namespace ID not found — skipping manifest KV store'));
    }
    return;
  }

  try {
    write(kvResource.id, JSON.stringify(manifest));
    if (!isQuiet()) {
      console.log(chalk.dim('  Deploy manifest stored in KV for runtime access'));
    }
  } catch {
    if (!isQuiet()) {
      console.log(chalk.dim('  ⚠ Could not store deploy manifest in KV — dashboard "Delete App" may not work'));
    }
  }
}
