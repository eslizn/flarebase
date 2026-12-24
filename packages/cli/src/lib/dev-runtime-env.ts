import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import chalk from 'chalk';
import { validateAdminConfig, type FlareBaseConfig } from '@flarebase/shared';
import { readExplicitEnvFile } from './env-file.js';
import { generateFunctionRegistry, scanFunctions, validateRouteNames } from './function-registry.js';
import { loadConfigSafe } from './load-config.js';
import { upsertEnvFile } from './local-secrets.js';
import { assertSingleD1ProjectConfig } from './project-runtime.js';
import { resolveRateLimitBindings } from './rate-limit-bindings.js';
import { RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS } from './deploy-shared.js';

const MANAGED_AUTH_ENV_KEYS = ['FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS'];
const MANAGED_AUTH_ENV_PREFIXES = ['FLAREBASE_OAUTH_', 'FLAREBASE_OIDC_'];
const DEV_CONFIG_ENV_ALLOWLIST_KEY = 'FLAREBASE_CONFIG_ENV_ALLOWLIST';
const DEV_CONFIG_ENV_DEFAULT_KEYS = new Set(['NODE_ENV', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET', 'SERVICE_KEY']);
const DEV_CONFIG_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RATE_LIMIT_PROFILE_ENV_PATTERN = /(?:^|_)RATE_LIMIT_PROFILE$/;
const MAX_RECENT_WRANGLER_STDERR_LINES = 12;
export const DEV_BUNDLE_VARS_FILENAME = '.dev.vars';
export const DEV_REQUIRED_COMPATIBILITY_FLAGS = RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS;
const LOCAL_DEV_BUILD_MARKER = 'FLAREBASE_LOCAL_DEV_BUILD';
export const LOCAL_DEV_BUILD_DEFINE = `${LOCAL_DEV_BUILD_MARKER}:true`;
const ANSI_ESCAPE_PATTERN = new RegExp(String.raw`\u001B\[[0-?]*[ -/]*[@-~]`, 'g');

export function resolveDevRateLimitBindings(): ReturnType<typeof resolveRateLimitBindings> {
  // Wrangler currently prints a noisy experimental "unsafe.bindings" warning for
  // CLI-generated rate limit bindings. Local dev already enforces the in-process
  // software counter layer, so we skip the ceiling bindings here to keep startup
  // output focused on actionable problems.
  return [];
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, '');
}

export function appendRecentOutputChunk(
  recentLines: string[],
  chunk: string,
  remainder = '',
): string {
  const combined = `${remainder}${stripAnsi(chunk)}`;
  const parts = combined.split(/\r?\n/);
  const nextRemainder = parts.pop() ?? '';

  for (const part of parts) {
    const line = part.trim();
    if (!line) continue;
    recentLines.push(line);
  }

  if (recentLines.length > MAX_RECENT_WRANGLER_STDERR_LINES) {
    recentLines.splice(0, recentLines.length - MAX_RECENT_WRANGLER_STDERR_LINES);
  }

  return nextRemainder;
}

export function flushRecentOutputRemainder(recentLines: string[], remainder: string): void {
  const line = stripAnsi(remainder).trim();
  if (!line) return;
  recentLines.push(line);
  if (recentLines.length > MAX_RECENT_WRANGLER_STDERR_LINES) {
    recentLines.splice(0, recentLines.length - MAX_RECENT_WRANGLER_STDERR_LINES);
  }
}

export function inferWranglerDevExitHint(diagnostics: string[]): string {
  const haystack = diagnostics.join('\n').toLowerCase();

  if (
    haystack.includes('eaddrinuse')
    || haystack.includes('address already in use')
    || haystack.includes('port is already in use')
  ) {
    return 'Another process is already using the selected dev or inspector port. Stop the other process, choose a different port, or rerun with --auto-port.';
  }

  if (
    haystack.includes('cannot find module')
    || haystack.includes('could not resolve')
    || haystack.includes('module not found')
    || haystack.includes('no such file or directory')
    || haystack.includes('enoent')
  ) {
    return 'A file or import referenced by the dev runtime could not be found. Check recent changes in flarebase.config.ts, config/, functions/, and wrangler.toml.';
  }

  if (
    haystack.includes('syntaxerror')
    || haystack.includes('unexpected token')
    || haystack.includes('parse error')
    || haystack.includes('failed to parse')
    || haystack.includes('toml')
  ) {
    return 'Wrangler could not parse your runtime config or source files. Check the reported file and line in flarebase.config.ts, wrangler.toml, or the generated runtime scaffold.';
  }

  if (
    haystack.includes('d1')
    && (haystack.includes('binding') || haystack.includes('database'))
  ) {
    return 'A D1 binding referenced by the local runtime is missing or mismatched. Check your database namespaces in flarebase.config.ts and the generated wrangler dev bindings.';
  }

  return 'Check the recent Wrangler stderr lines below. Common causes are config syntax errors, missing imports, or local binding mismatches.';
}

export function shouldSuppressWranglerStderrLine(line: string): boolean {
  const normalized = stripAnsi(line).trim();
  if (!normalized) return false;

  return (
    /processing .*wrangler.* configuration:/i.test(normalized)
    || /"unsafe" fields are experimental and may change or break at any time\./i.test(normalized)
  );
}

export function filterWranglerStderrChunkForDisplay(
  chunk: string,
  remainder = '',
): { display: string; remainder: string } {
  const combined = `${remainder}${chunk}`;
  const parts = combined.split(/\r?\n/);
  const nextRemainder = parts.pop() ?? '';
  const visibleLines = parts.filter((line) => !shouldSuppressWranglerStderrLine(line));

  return {
    display: visibleLines.length > 0 ? `${visibleLines.join('\n')}\n` : '',
    remainder: nextRemainder,
  };
}

export function flushWranglerStderrDisplayRemainder(remainder: string): string {
  if (!remainder || shouldSuppressWranglerStderrLine(remainder)) return '';
  return `${remainder}\n`;
}

function isManagedAuthEnvKey(key: string): boolean {
  return MANAGED_AUTH_ENV_KEYS.includes(key)
    || MANAGED_AUTH_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function assertNoLocalDevBuildMarker(
  fileEnv: Record<string, string>,
  shellEnv: Record<string, string | undefined>,
): void {
  if (
    Object.prototype.hasOwnProperty.call(fileEnv, LOCAL_DEV_BUILD_MARKER)
    || typeof shellEnv[LOCAL_DEV_BUILD_MARKER] === 'string'
  ) {
    throw new Error(
      `${LOCAL_DEV_BUILD_MARKER} is a CLI-owned compile-time selector and cannot be set `
      + 'through --env-file or the process environment.',
    );
  }
  if (Object.hasOwn(fileEnv, 'FLAREBASE_RUNTIME_MODE') || typeof shellEnv.FLAREBASE_RUNTIME_MODE === 'string') {
    throw new Error('FLAREBASE_RUNTIME_MODE is managed by the launcher and cannot be overridden.');
  }
}

/**
 * Build the exact environment used by config evaluation and the local Worker.
 * The selected file takes precedence. Only known inputs and explicitly
 * allowlisted process keys are passed on; never copy the whole shell.
 */
export function collectDevRuntimeConfigEnv(
  fileEnv: Record<string, string>,
  shellEnv: Record<string, string | undefined>,
  hasFile = false,
): Record<string, string> {
  assertNoLocalDevBuildMarker(fileEnv, shellEnv);
  const runtimeEnv = { ...fileEnv };
  const explicitAllowlist = new Set(
    (fileEnv[DEV_CONFIG_ENV_ALLOWLIST_KEY] ?? shellEnv[DEV_CONFIG_ENV_ALLOWLIST_KEY] ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter((key) => DEV_CONFIG_ENV_KEY_PATTERN.test(key)),
  );

  for (const [key, value] of Object.entries(shellEnv)) {
    if (typeof value !== 'string' || Object.prototype.hasOwnProperty.call(runtimeEnv, key)) {
      continue;
    }
    // Keep file-managed OAuth separate from any credentials inherited by the CLI.
    if (isManagedAuthEnvKey(key) && hasFile) continue;
    if (
      DEV_CONFIG_ENV_DEFAULT_KEYS.has(key)
      || isManagedAuthEnvKey(key)
      || RATE_LIMIT_PROFILE_ENV_PATTERN.test(key)
      || explicitAllowlist.has(key)
    ) {
      runtimeEnv[key] = value;
    }
  }

  return runtimeEnv;
}

export function serializeDevBundleVars(values: Record<string, string>): string {
  const lines = [
    '# Auto-generated by flarebase dev. Local-only; do not package or commit.',
  ];

  for (const key of Object.keys(values).sort()) {
    if (!DEV_CONFIG_ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid development environment variable name: ${key}`);
    }
    const encoded = JSON.stringify(values[key])
      // dotenv-expand treats unescaped dollar signs as interpolation. Keep the
      // project value byte-for-byte when Wrangler reads the generated file.
      .replace(/\$/g, '\\$');
    lines.push(`${key}=${encoded}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Materialize the exact Worker bindings for local Wrangler. The file lives
 * only inside the ignored dev target, is replaced atomically on every sync so
 * removed keys cannot linger, and is never passed through command-line args.
 */
export function writeDevBundleVars(
  bundleDir: string,
  values: Record<string, string>,
): string {
  assertNoLocalDevBuildMarker(values, {});
  mkdirSync(bundleDir, { recursive: true });
  const targetPath = join(bundleDir, DEV_BUNDLE_VARS_FILENAME);
  const tempPath = join(
    bundleDir,
    `${DEV_BUNDLE_VARS_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    writeFileSync(tempPath, serializeDevBundleVars(values), {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
    // Preserve the contract even on platforms/filesystems that ignore the
    // create mode during rename.
    chmodSync(targetPath, 0o600);
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      /* rename succeeded or temp cleanup is non-fatal */
    }
  }

  return targetPath;
}

export function resolveWranglerDevProcessEnv(
  shellEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  assertNoLocalDevBuildMarker({}, shellEnv);
  return {
    ...shellEnv,
    // A bundle-local .dev.vars is the sole Worker env source. Force this off
    // even when the caller's shell opted into Wrangler's broad process-env
    // compatibility switch.
    CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
  };
}


function generateDevSecret(): string {
  return randomBytes(32).toString('hex');
}

export function resolveWorkerVarBindings(sidecarPort?: number): string[] {
  const vars: string[] = [
    // `flarebase dev` owns the local Wrangler listener, which supplies the CF
    // client-IP compatibility header.
    'FLAREBASE_RUNTIME_MODE:local-development',
  ];

  if (sidecarPort) {
    vars.push(`FLAREBASE_DEV_SIDECAR_PORT:${sidecarPort}`);
  }

  const internalWorkerUrl = process.env.FLAREBASE_INTERNAL_WORKER_URL?.trim();
  if (internalWorkerUrl) {
    vars.push(`FLAREBASE_INTERNAL_WORKER_URL:${internalWorkerUrl.replace(/\/+$/, '')}`);
  }

  return vars;
}

export function resolveWorkerCompileDefinitions(): string[] {
  return [LOCAL_DEV_BUILD_DEFINE];
}

export function evaluateDevConfig(
  configPath: string,
  projectDir: string,
  envValues: Record<string, string>,
): Record<string, unknown> {
  const config = loadConfigSafe(configPath, projectDir, {
    env: envValues,
  });
  assertSingleD1ProjectConfig(config);
  validateAdminConfig(config as FlareBaseConfig);
  return config;
}

export function missingDevJwtSecrets(env: Record<string, string>): string[] {
  return ['JWT_USER_SECRET', 'JWT_ADMIN_SECRET'].filter((key) => !env[key]?.trim());
}

export function ensureDevJwtSecrets(envFile?: string, shellEnv = process.env): string[] {
  const current = collectDevRuntimeConfigEnv(readExplicitEnvFile(envFile), shellEnv, !!envFile);
  const missing = missingDevJwtSecrets(current);
  if (missing.length === 0) return [];
  if (!envFile) {
    throw new Error(`Set ${missing.join(', ')} in the process environment or use --env-file with a private file.`);
  }
  upsertEnvFile(envFile, Object.fromEntries(missing.map((key) => [key, generateDevSecret()])), '# FlareBase runtime variables');
  return missing;
}

// ─── Helper: Functions Registry Rebuild ───

export function rebuildFunctionsRegistry(functionsDir: string, registryPath: string): void {
  try {
    const functions = existsSync(functionsDir) ? scanFunctions(functionsDir) : [];
    // Plugin functions are registered at runtime from config.plugins[] (Explicit Import Pattern).
    validateRouteNames(functions);
    generateFunctionRegistry(functions, registryPath, {
      configImportPath: './generated-config.js',
      functionsImportBasePath: relative(dirname(registryPath), functionsDir).replace(/\\/g, '/'),
    });

    if (functions.length > 0) {
      console.log(
        chalk.green('✓'),
        `Registry rebuilt: ${functions.length} function(s) →`,
        functions.map((f) => chalk.cyan(f.name)).join(', '),
      );
    } else {
      console.log(
        chalk.green('✓'),
        'Registry rebuilt: 0 user function(s) — plugin functions remain available',
      );
    }
  } catch (err) {
    console.error(chalk.red('✗'), 'Failed to rebuild functions registry:', (err as Error).message);
  }
}

export function getPathSignature(path: string): string | null {
  try {
    const content = readFileSync(path);
    return createHash('sha1').update(content).digest('hex');
  } catch {
    return null;
  }
}

export function listConfigWatchFiles(configDir: string): string[] {
  const files: string[] = [];
  const queue = [configDir];

  while (queue.length > 0) {
    const currentDir = queue.pop();
    if (!currentDir) continue;

    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (/\.(ts|js|mts|cts|mjs|cjs)$/.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }

  return files;
}
