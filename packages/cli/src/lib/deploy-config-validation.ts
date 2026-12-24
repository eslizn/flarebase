import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import chalk from 'chalk';
import { resolveDatabaseTables, validateAdminConfig, type FlareBaseConfig, type ServiceKeyEntry } from '@flarebase/shared';
import { raiseCliError } from './agent-contract.js';
import { bindCloudflareDeploy } from './bind-cloudflare-deploy.js';
import { isQuiet } from './cli-context.js';
import { normalizeProvenCloudflareWorkerOrigin } from './cloudflare-deploy-manifest.js';
import { reservedHostedRuntimeNames } from './deploy-secrets.js';
import { isSafeWorkerBindingName } from './deploy-shared.js';
import { resolveProjectWorkerName } from './project-runtime.js';

export const ANSI_ESCAPE_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, 'g');
const PROJECT_POST_SCAFFOLD_HOOK_TIMEOUT_MS = 5 * 60_000;

export function extractWorkerUrlFromWranglerDeployOutput(output: string): string {
  const normalized = output.replace(ANSI_ESCAPE_REGEX, '');
  const matches = [...normalized.matchAll(/https:\/\/[^\s<>"'`]+/g)].map((match) => match[0]);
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

export function resolveWorkerNameFromProject(projectDir: string): string {
  return resolveProjectWorkerName(projectDir);
}

export function resolveDeployedWorkerUrl(projectDir: string, deployOutput: string): string {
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

export function parseBootstrapAdminOrigin(value: string): URL {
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

export function resolveCloudflareEmailBinding(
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

export function assertReleasePostDeployWorkerUrl(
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

  // ─── Wildcard CORS in release mode ───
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
  const serviceKeys = config.serviceKeys as { keys?: Partial<ServiceKeyEntry>[] } | undefined;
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
      && rootKeys.every((key) => !!key.constraints?.ipCidr?.length)
    ) {
      warnings.push(
        'All root-tier Service Keys are request-scoped via ipCidr constraints. ' +
          'Internal FlareBase self-calls for auth hooks, storage hooks, and function admin helpers ' +
          'need at least one root-tier key without an IP restriction. Prefer a dedicated root key with secretRef: \'SERVICE_KEY\'.',
      );
    }
  }

  try {
    validateAdminConfig(config);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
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


type PostScaffoldHookRunner = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: 'inherit' | 'pipe'; timeout: number },
) => unknown;

export function runProjectPostScaffoldHook(
  projectDir: string,
  runner: PostScaffoldHookRunner = (command, args, options) =>
    execFileSync(command, args, options),
): void {
  const hookPath = join(projectDir, 'scripts', 'flarebase-post-scaffold.mjs');
  if (!existsSync(hookPath)) return;

  if (!isQuiet()) {
    console.log(chalk.dim(`  Running project post-scaffold hook: ${basename(hookPath)}`));
  }
  try {
    runner(process.execPath, [hookPath, '--project-dir', projectDir], {
      cwd: projectDir,
      stdio: isQuiet() ? 'pipe' : 'inherit',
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
        { cause: error },
      );
    }
    throw new Error(
      `Project post-scaffold hook failed: ${String(failure.message ?? error)}`,
      { cause: error },
    );
  }
}
