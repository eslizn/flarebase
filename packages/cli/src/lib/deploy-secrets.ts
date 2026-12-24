import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { isQuiet } from './cli-context.js';
import { readExplicitEnvFile } from './env-file.js';
import {
  DEPLOY_CONTROL_WORKER_SECRET_NAMES,
  RESERVED_HOSTED_WORKER_SECRET_NAMES,
  listWranglerSecretNames,
} from './wrangler-secrets.js';

const PERSISTED_SECRETS_MAX_BYTES = 64 * 1024;
const PERSISTED_SECRETS_MAX_ENTRIES = 256;
const PERSISTED_SECRET_VALUE_MAX_BYTES = 16 * 1024;
const MANAGED_SECRET_NAMES = ['SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET'] as const;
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
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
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
    let oldEnoughToOverridePidReuse: boolean;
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

export function reservedHostedRuntimeNames(names: Iterable<string>): string[] {
  const present = new Set(names);
  return RESERVED_HOSTED_WORKER_SECRET_NAMES.filter((name) => present.has(name));
}

export function assertNoReservedReleaseSecretVars(vars: Record<string, string>): void {
  const reserved = reservedHostedRuntimeNames(Object.keys(vars));
  if (reserved.length === 0) return;

  throw new Error(
    `The deployment env file must not define protected hosted runtime binding(s): ${reserved.join(', ')}. `
    + 'Production config and email action URLs are bundled from flarebase.config.ts; test/mock endpoint overrides are local-only. '
    + 'Remove those exact entries; they are never valid production secrets.',
  );
}

export function assertNoDeployOnlyReleaseSecretVars(vars: Record<string, string>): void {
  const present = new Set(Object.keys(vars));
  const forbidden = DEPLOY_CONTROL_WORKER_SECRET_NAMES.filter((name) => present.has(name));
  if (forbidden.length === 0) return;

  throw new Error(
    `The deployment env file must not define deploy/control credential(s): ${forbidden.join(', ')}. `
    + 'Pass deployment credentials through the CLI process environment instead. They are not Worker application secrets.',
  );
}

export function assertNoActiveHostedDeployProcessOverrides(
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

export function assertNoDeployOnlyRemoteWorkerSecrets(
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

export function assertNoReservedRemoteWorkerSecrets(secretNames: Set<string>): void {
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
  let raw: string;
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
  let candidate: string;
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
export function prepareAtomicDeploySecrets(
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
      console.log(chalk.yellow('  ⚠ Runtime Cloudflare API access enabled but no explicit Cloudflare token provided.'));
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

export function resolveReleaseSecretVars(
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

export function collectAuthEnvWarnings(vars: Record<string, string>): string[] {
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

