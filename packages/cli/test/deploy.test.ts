/**
 * Tests for CLI deploy command — validateConfig, scanFunctions, generateFunctionRegistry.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateConfig, verifyBootstrapAdminDomain, _internals } from '../src/commands/deploy.js';
import { resolveRateLimitBindings } from '../src/lib/rate-limit-bindings.js';
import {
  readCloudflareDeployManifest,
  writeCloudflareDeployManifest,
  type CloudflareDeployManifest,
  type CloudflareResourceRecord,
} from '../src/lib/cloudflare-deploy-manifest.js';
import {
  buildManagedD1DatabaseName,
  buildManagedR2BucketName,
} from '../src/lib/managed-resource-names.js';

const {
  scanFunctions,
  generateFunctionRegistry,
  inspectAuthEnv,
  collectAuthEnvWarnings,
  copyDevelopmentAuthProviderToRelease,
  parseKvNamespaceListOutput,
  parseD1DatabaseListOutput,
  assertRequiredBindingCoverage,
  buildManagedWorkerResourceName,
  assertCloudflareAccountContinuity,
  assertWorkerIdentityContinuity,
  resolveAdminUrlFromRuntime,
  resolveReleaseSecretVars,
  scavengeStaleDeploySecrets,
  registerDeploySecretCleanup,
  registerDeploySubprocessTimeout,
  prepareAtomicDeploySecrets,
  extractWorkerVersionIdFromWranglerDeployOutput,
  runProjectPostScaffoldHook,
  createDeployAppBundle,
  assertReleasePostDeployWorkerUrl,
  resolveDeployedWorkerUrl,
  assertNoReservedReleaseSecretVars,
  assertNoDeployOnlyReleaseSecretVars,
  assertNoDeployOnlyRemoteWorkerSecrets,
  assertNoActiveHostedDeployProcessOverrides,
  assertNoReservedRemoteWorkerSecrets,
  resolveCloudflareEmailBinding,
} = _internals;

let tmpDir: string;

function findSentinelInSmallRegularFiles(root: string, sentinel: string): string[] {
  const matches: string[] = [];
  const pending = [root];
  const needle = Buffer.from(sentinel);
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const stats = statSync(path);
      if (stats.isDirectory()) {
        pending.push(path);
      } else if (stats.isFile() && stats.size <= 2 * 1024 * 1024) {
        if (readFileSync(path).includes(needle)) matches.push(path);
      }
    }
  }
  return matches;
}

function manifestWithResource(
  resource: CloudflareResourceRecord,
  workerName = 'synthetic-worker',
): CloudflareDeployManifest {
  return {
    version: 2,
    deployedAt: '2026-01-01T00:00:00.000Z',
    accountId: '9def174e0c9c444685b8c773d076ce4b',
    worker: { name: workerName, url: `https://${workerName}.owner.workers.dev` },
    resources: [resource],
  };
}

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-deploy-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ======================================================================
// 1. validateConfig — Edge cases
// ======================================================================

describe('validateConfig — Edge cases', () => {
  it('rejects an old authentication provider before any deployment actions', () => {
    const errors: string[] = [];
    validateConfig({ release: true, auth: { provider: 'postgres', connectionString: 'AUTH_OLD_URL' } }, [], errors);
    expect(errors).toContain('auth.provider and auth.connectionString have been removed. Authentication uses the primary DB binding.');
  });
  it('rejects inline CAPTCHA secrets in release config so they cannot enter the bundle', () => {
    const warnings: string[] = [];
    const errors: string[] = [];

    validateConfig({
      release: true,
      baseUrl: 'https://api.example.test',
      captcha: {
        siteKey: 'synthetic-site-key',
        secretKey: 'must-not-be-bundled',
        hostnames: ['api.example.test'],
      },
    }, warnings, errors);

    expect(errors).toContainEqual(expect.stringMatching(/must not embed captcha\.secretKey/i));
  });

  it('rejects CAPTCHA fail-open for a cloud deployment', () => {
    const warnings: string[] = [];
    const errors: string[] = [];

    validateConfig({
      release: false,
      captcha: {
        siteKey: 'synthetic-site-key',
        hostnames: ['api.example.test'],
        failMode: 'open',
      },
    }, warnings, errors);

    expect(errors).toContainEqual(expect.stringMatching(/trusted local-development runtime/i));
  });

  it('empty tables object', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        database: { tables: {} },
      },
      warnings,
      errors,
    );
    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it.each(['databases', 'd1'])('rejects removed storage config %s', (key) => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig({ release: true, [key]: {} }, warnings, errors);
    expect(errors).toContainEqual(expect.stringContaining(`config.${key} has been removed`));
  });

  it('config without tables key', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
      },
      warnings,
      errors,
    );
    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it('does not warn for non-view tables with write rules', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        database: {
          tables: {
            posts: {
              access: { insert: 'true', update: 'true', delete: 'true' },
            },
          },
        },
      },
      warnings,
      errors,
    );

    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it('rejects unsafe Cloudflare email binding names during deploy validation', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig({
      release: true,
      email: {
        provider: 'cloudflare',
        from: 'noreply@example.com',
        binding: 'EMAIL\n[[send_email]]',
      },
    }, warnings, errors);

    expect(errors).toContainEqual(expect.stringMatching(/email\.binding.*JavaScript identifier/i));
  });
});

describe('version-bound deploy secrets', () => {
  const validManagedSecrets = {
    SERVICE_KEY: '0123456789abcdef'.repeat(4),
    JWT_USER_SECRET: '123456789abcdef0'.repeat(4),
    JWT_ADMIN_SECRET: '23456789abcdef01'.repeat(4),
    SERVICE_KEY_CREATED_AT: '2026-01-01T00:00:00.000Z',
    SERVICE_KEY_UPDATED_AT: '2026-01-01T00:00:00.000Z',
  };

  it('rejects reserved hosted runtime names from release vars without exposing values', () => {
    expect(() => assertNoReservedReleaseSecretVars({
      FLAREBASE_CONFIG: 'sensitive-config-value',
      FLAREBASE_TEST: 'sensitive-test-value',
      FLAREBASE_TEST_BUILD: 'true',
      FLAREBASE_LOCAL_DEV_BUILD: 'true',
      SAFE_SECRET: 'kept',
    })).toThrow(/protected hosted runtime binding.*FLAREBASE_CONFIG, FLAREBASE_TEST, FLAREBASE_TEST_BUILD, FLAREBASE_LOCAL_DEV_BUILD/i);

    try {
      assertNoReservedReleaseSecretVars({ FLAREBASE_CONFIG: 'must-not-appear' });
    } catch (error) {
      expect((error as Error).message).not.toContain('must-not-appear');
    }
  });

  it('rejects mock email and action URL overrides from hosted release secrets', () => {
    expect(() => assertNoReservedReleaseSecretVars({
      FLAREBASE_INTERNAL_WORKER_URL: 'https://sink.example.test/internal',
      FLAREBASE_EMAIL_API_URL: 'https://sink.example.test',
      FLAREBASE_SMS_API_URL: 'https://sink.example.test/sms',
      FLAREBASE_APP_WEB_RESET_PASSWORD_URL: 'https://sink.example.test/reset',
    })).toThrow(
      /FLAREBASE_INTERNAL_WORKER_URL.*FLAREBASE_EMAIL_API_URL.*FLAREBASE_SMS_API_URL.*FLAREBASE_APP_WEB_RESET_PASSWORD_URL/i,
    );
  });

  it('rejects deploy/control credentials from Worker release secret input', () => {
    expect(() => assertNoDeployOnlyReleaseSecretVars({
      CLOUDFLARE_API_TOKEN: 'cloudflare-sentinel',
      NEON_API_KEY: 'neon-sentinel',
      GITHUB_TOKEN: 'github-sentinel',
    })).toThrow(/CLOUDFLARE_API_TOKEN, NEON_API_KEY, GITHUB_TOKEN/i);
    try {
      assertNoDeployOnlyReleaseSecretVars({ GITHUB_TOKEN: 'must-not-appear' });
    } catch (error) {
      expect((error as Error).message).not.toContain('must-not-appear');
    }
  });

  it('rejects remote deploy credentials and gates mapped self-destruct credentials', () => {
    expect(() => assertNoDeployOnlyRemoteWorkerSecrets(
      new Set(['CLOUDFLARE_API_TOKEN', 'GITHUB_TOKEN']),
      false,
    )).toThrow(/secret delete CLOUDFLARE_API_TOKEN[\s\S]*secret delete GITHUB_TOKEN/i);
    expect(() => assertNoDeployOnlyRemoteWorkerSecrets(
      new Set(['CF_API_TOKEN', 'CF_ACCOUNT_ID']),
      false,
    )).toThrow(/CF_API_TOKEN, CF_ACCOUNT_ID/i);
    expect(() => assertNoDeployOnlyRemoteWorkerSecrets(
      new Set(['CF_API_TOKEN', 'CF_ACCOUNT_ID']),
      true,
    )).not.toThrow();
  });

  it('rejects active ambient test/config overrides before hosted deploy evaluation', () => {
    expect(() => assertNoActiveHostedDeployProcessOverrides(
      {
        FLAREBASE_CONFIG: '{"release":false}',
        FLAREBASE_TEST_BUILD: 'true',
        FLAREBASE_LOCAL_DEV_BUILD: 'true',
        FLAREBASE_DEV_SIDECAR_PORT: '8788',
        FLAREBASE_INTERNAL_WORKER_URL: 'https://sink.example.test/internal',
        FLAREBASE_SMS_API_URL: 'https://sink.example.test/sms',
        FLAREBASE_USE_TEST_CONFIG: 'true',
        VITEST_WORKER_ID: 'synthetic-worker',
        NODE_ENV: 'test',
        FLAREBASE_RUNTIME_MODE: 'self-hosted',
      },
    )).toThrow(
      /FLAREBASE_CONFIG, FLAREBASE_TEST_BUILD, FLAREBASE_LOCAL_DEV_BUILD, FLAREBASE_DEV_SIDECAR_PORT, FLAREBASE_INTERNAL_WORKER_URL, FLAREBASE_SMS_API_URL, FLAREBASE_USE_TEST_CONFIG, VITEST_WORKER_ID, NODE_ENV, FLAREBASE_RUNTIME_MODE/i,
    );
    expect(() => assertNoActiveHostedDeployProcessOverrides(
      { NODE_ENV: 'production', FLAREBASE_RUNTIME_MODE: 'cloudflare', VITEST: '0' },
    )).not.toThrow();
  });

  it('fails closed on legacy remote reserved secrets with an explicit deletion path', () => {
    expect(() => assertNoReservedRemoteWorkerSecrets(new Set([
      'SERVICE_KEY',
      'FLAREBASE_CONFIG',
      'FLAREBASE_TEST',
      'FLAREBASE_TEST_BUILD',
      'FLAREBASE_LOCAL_DEV_BUILD',
      'FLAREBASE_DEV_SIDECAR_PORT',
      'FLAREBASE_INTERNAL_WORKER_URL',
      'FLAREBASE_SMS_API_URL',
    ]))).toThrow(
      /secret delete FLAREBASE_CONFIG[\s\S]*secret delete FLAREBASE_TEST_BUILD[\s\S]*secret delete FLAREBASE_LOCAL_DEV_BUILD[\s\S]*secret delete FLAREBASE_DEV_SIDECAR_PORT[\s\S]*secret delete FLAREBASE_INTERNAL_WORKER_URL[\s\S]*secret delete FLAREBASE_SMS_API_URL/i,
    );
    expect(() => assertNoReservedRemoteWorkerSecrets(new Set(['SERVICE_KEY'])))
      .not.toThrow();
  });

  it('bounds a project post-scaffold hook and reports an actionable timeout', () => {
    const scriptsDir = join(tmpDir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, 'flarebase-post-scaffold.mjs'), '// synthetic hook\n');
    const runner = vi.fn(() => {
      throw Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' });
    });

    expect(() => runProjectPostScaffoldHook(tmpDir, runner)).toThrow(
      /post-scaffold hook exceeded 5 minutes.*bounded and non-interactive/i,
    );
    expect(runner).toHaveBeenCalledWith(
      process.execPath,
      [join(scriptsDir, 'flarebase-post-scaffold.mjs'), '--project-dir', tmpDir],
      { cwd: tmpDir, stdio: 'inherit', timeout: 5 * 60_000 },
    );
  });

  it('skips the post-scaffold runner when the project hook is absent', () => {
    const runner = vi.fn();
    expect(() => runProjectPostScaffoldHook(tmpDir, runner)).not.toThrow();
    expect(runner).not.toHaveBeenCalled();
  });

  it('extracts only a canonical Wrangler Worker version id for finalization ownership', () => {
    expect(extractWorkerVersionIdFromWranglerDeployOutput([
      'Uploaded synthetic-worker',
      'Current Version ID: 11111111-2222-4333-8444-555555555555',
    ].join('\n'))).toBe('11111111-2222-4333-8444-555555555555');
    expect(extractWorkerVersionIdFromWranglerDeployOutput(
      'Worker Version ID: 11111111-2222-3333-4444-not-a-uuid',
    )).toBeNull();
  });

  it('terminates a hung Wrangler deploy before the Turnstile in-flight grace expires', async () => {
    vi.useFakeTimers();
    const kill = vi.fn(() => true);
    const onTimeout = vi.fn();
    const dispose = registerDeploySubprocessTimeout({ kill }, onTimeout);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(kill).toHaveBeenLastCalledWith('SIGKILL');

    dispose();
    vi.useRealTimers();
  });

  it('scavenges dead-owner files and registers signal/exit cleanup for the live file', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    mkdirSync(flarebaseDir, { recursive: true });
    const stale = join(flarebaseDir, '.deploy-secrets-99999999-aaaaaaaaaaaa.json');
    const live = join(flarebaseDir, `.deploy-secrets-${process.pid}-bbbbbbbbbbbb.json`);
    writeFileSync(stale, '{"secret":"synthetic"}', { mode: 0o600 });
    writeFileSync(live, '{"secret":"synthetic"}', { mode: 0o600 });

    expect(scavengeStaleDeploySecrets(flarebaseDir)).toContain(stale);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(live)).toBe(true);

    const beforeExit = process.listenerCount('exit');
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');
    const dispose = registerDeploySecretCleanup(live);
    expect(process.listenerCount('exit')).toBe(beforeExit + 1);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm + 1);
    dispose();
    expect(existsSync(live)).toBe(false);
    expect(process.listenerCount('exit')).toBe(beforeExit);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
  });

  it('prepares first-deploy secrets in one mode-0600 file without persisting Turnstile', () => {
    writeFileSync(join(tmpDir, '.env.release'), [
      'SYNTHETIC_SECRET=from-release-env',
      'SERVICE_KEY=must-be-ignored',
    ].join('\n'));

    const secretsPath = prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      {
        storeCfCredentials: false,
        turnstileSecret: 'synthetic-turnstile-secret',
      },
    );

    expect(secretsPath).toBeTruthy();
    const payload = JSON.parse(readFileSync(secretsPath!, 'utf8')) as Record<string, string>;
    expect(payload).toMatchObject({
      SYNTHETIC_SECRET: 'from-release-env',
      TURNSTILE_SECRET: 'synthetic-turnstile-secret',
    });
    expect(payload.SERVICE_KEY).not.toBe('must-be-ignored');
    expect(payload.SERVICE_KEY).toHaveLength(64);
    expect(payload.JWT_USER_SECRET).toHaveLength(64);
    expect(payload.JWT_ADMIN_SECRET).toHaveLength(64);
    expect(payload).not.toHaveProperty('FLAREBASE_RUNTIME_MODE');
    if (process.platform !== 'win32') {
      // NTFS cannot represent POSIX 0600; Node reports 0o666 on Windows.
      expect(statSync(secretsPath!).mode & 0o777).toBe(0o600);
    }

    const persisted = JSON.parse(
      readFileSync(join(tmpDir, '.flarebase', 'secrets.json'), 'utf8'),
    ) as Record<string, string>;
    expect(persisted.SERVICE_KEY).toBe(payload.SERVICE_KEY);
    expect(persisted).not.toHaveProperty('TURNSTILE_SECRET');
  });

  it('never writes reserved runtime names into a Wrangler secrets file', () => {
    writeFileSync(join(tmpDir, '.env.release'), [
      'SAFE_SECRET=synthetic',
      'FLAREBASE_TEST=1',
    ].join('\n'));

    expect(() => prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      { storeCfCredentials: false },
    )).toThrow(/\.env\.release must not define.*FLAREBASE_TEST/i);
    expect(existsSync(join(tmpDir, '.flarebase'))).toBe(false);
  });

  it('rejects symlinked, oversized, and non-string persisted secret stores', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    const secretsPath = join(flarebaseDir, 'secrets.json');
    const outsidePath = join(tmpDir, 'outside-secrets.json');
    mkdirSync(flarebaseDir, { recursive: true });
    writeFileSync(outsidePath, JSON.stringify(validManagedSecrets));
    symlinkSync(outsidePath, secretsPath);

    expect(() => prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      { storeCfCredentials: false },
    )).toThrow(/regular file.*symbolic link/i);
    expect(readFileSync(outsidePath, 'utf-8')).toBe(JSON.stringify(validManagedSecrets));

    rmSync(secretsPath);
    writeFileSync(secretsPath, 'x'.repeat(64 * 1024 + 1));
    expect(() => prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      { storeCfCredentials: false },
    )).toThrow(/64 KiB safety limit/i);

    writeFileSync(secretsPath, JSON.stringify({ SERVICE_KEY: { nested: 'not-a-string' } }));
    expect(() => prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      { storeCfCredentials: false },
    )).toThrow(/string values only/i);
  });

  it('repairs persisted secret permissions even when no secret content changes', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    const secretsPath = join(flarebaseDir, 'secrets.json');
    mkdirSync(flarebaseDir, { recursive: true });
    writeFileSync(secretsPath, JSON.stringify(validManagedSecrets));
    chmodSync(secretsPath, 0o644);

    prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      { storeCfCredentials: false },
    );

    if (process.platform !== 'win32') {
      // NTFS cannot represent POSIX 0600; Node reports 0o666 on Windows.
      expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(secretsPath, 'utf-8'))).toEqual(validManagedSecrets);
  });

  it('regenerates weak or duplicate local managed secrets before first upload', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    const secretsPath = join(flarebaseDir, 'secrets.json');
    const reusableUserSecret = validManagedSecrets.JWT_USER_SECRET;
    mkdirSync(flarebaseDir, { recursive: true });
    writeFileSync(secretsPath, JSON.stringify({
      ...validManagedSecrets,
      SERVICE_KEY: 'a'.repeat(64),
      JWT_USER_SECRET: reusableUserSecret,
      JWT_ADMIN_SECRET: reusableUserSecret,
    }));

    const deploySecretsPath = prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      false,
      { storeCfCredentials: false },
    );
    const persisted = JSON.parse(readFileSync(secretsPath, 'utf-8')) as Record<string, string>;
    const uploaded = JSON.parse(readFileSync(deploySecretsPath!, 'utf-8')) as Record<string, string>;
    const managedValues = ['SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET']
      .map((name) => persisted[name]);

    expect(persisted.SERVICE_KEY).not.toBe('a'.repeat(64));
    expect(persisted.JWT_USER_SECRET).toBe(reusableUserSecret);
    expect(persisted.JWT_ADMIN_SECRET).not.toBe(reusableUserSecret);
    expect(new Set(managedValues).size).toBe(3);
    for (const value of managedValues) {
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      expect(new Set(value).size).toBeGreaterThanOrEqual(8);
    }
    expect(uploaded).toMatchObject({
      SERVICE_KEY: persisted.SERVICE_KEY,
      JWT_USER_SECRET: persisted.JWT_USER_SECRET,
      JWT_ADMIN_SECRET: persisted.JWT_ADMIN_SECRET,
    });
    if (process.platform !== 'win32') {
      // NTFS cannot represent POSIX 0600; Node reports 0o666 on Windows.
      expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    }
  });

  it('fails closed before publish when an existing Worker has no local managed-secret authority', () => {
    expect(() => prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      true,
      {
        storeCfCredentials: false,
        remoteSecretNames: new Set(['SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET']),
      },
    )).toThrow(/existing remote SERVICE_KEY.*Restore the private secrets file.*rotation\/recovery/i);

    const flarebaseDir = join(tmpDir, '.flarebase');
    expect(existsSync(join(flarebaseDir, 'secrets.json'))).toBe(false);
    expect(existsSync(flarebaseDir)
      ? readdirSync(flarebaseDir).filter((name) => name.startsWith('.deploy-secrets-'))
      : []).toEqual([]);
  });

  it('does not replace weak local authority while retaining an unknown live secret', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    const secretsPath = join(flarebaseDir, 'secrets.json');
    const hostile = {
      ...validManagedSecrets,
      SERVICE_KEY: 'a'.repeat(64),
    };
    mkdirSync(flarebaseDir, { recursive: true });
    writeFileSync(secretsPath, JSON.stringify(hostile));

    expect(() => prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      true,
      {
        storeCfCredentials: false,
        remoteSecretNames: new Set(['SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET']),
      },
    )).toThrow(/existing remote SERVICE_KEY.*valid authoritative local value/i);
    expect(JSON.parse(readFileSync(secretsPath, 'utf-8'))).toEqual(hostile);
    if (process.platform !== 'win32') {
      // NTFS cannot represent POSIX 0600; Node reports 0o666 on Windows.
      expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    }
  });

  it('retains verified local authority without re-uploading existing managed secrets', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    const secretsPath = join(flarebaseDir, 'secrets.json');
    mkdirSync(flarebaseDir, { recursive: true });
    writeFileSync(secretsPath, JSON.stringify(validManagedSecrets));

    const deploySecretsPath = prepareAtomicDeploySecrets(
      tmpDir,
      '0123456789abcdef0123456789abcdef',
      true,
      {
        storeCfCredentials: false,
        remoteSecretNames: new Set(['SERVICE_KEY', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET']),
      },
    );

    expect(deploySecretsPath).toBeNull();
    expect(JSON.parse(readFileSync(secretsPath, 'utf-8'))).toEqual(validManagedSecrets);
    if (process.platform !== 'win32') {
      // NTFS cannot represent POSIX 0600; Node reports 0o666 on Windows.
      expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    }
  });

  it('maps an explicit self-destruct token only to the scoped runtime name', () => {
    const sentinel = 'self-destruct-token-sentinel-9c70a1';
    const previous = process.env.FLAREBASE_SELF_DESTRUCT_CF_TOKEN;
    process.env.FLAREBASE_SELF_DESTRUCT_CF_TOKEN = sentinel;

    try {
      const secretsPath = prepareAtomicDeploySecrets(
        tmpDir,
        '0123456789abcdef0123456789abcdef',
        false,
        { storeCfCredentials: true },
      );
      const payload = JSON.parse(readFileSync(secretsPath!, 'utf8')) as Record<string, string>;
      expect(payload.CF_API_TOKEN).toBe(sentinel);
      expect(payload.CF_ACCOUNT_ID).toBe('0123456789abcdef0123456789abcdef');
      expect(payload).not.toHaveProperty('FLAREBASE_SELF_DESTRUCT_CF_TOKEN');
      expect(payload).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
    } finally {
      if (previous === undefined) delete process.env.FLAREBASE_SELF_DESTRUCT_CF_TOKEN;
      else process.env.FLAREBASE_SELF_DESTRUCT_CF_TOKEN = previous;
    }
  });

});

describe('Cloudflare resource provisioning fail-closed', () => {
  it('builds stable, bounded, character-safe names that isolate Workers', () => {
    const longWorker = `worker-${'a'.repeat(100)}`;
    const longResource = `resource_${'b'.repeat(100)}`;
    const first = buildManagedWorkerResourceName(longWorker, 'hyperdrive', longResource);
    const repeated = buildManagedWorkerResourceName(longWorker, 'hyperdrive', longResource);
    const otherWorker = buildManagedWorkerResourceName(
      `${longWorker}-other`,
      'hyperdrive',
      longResource,
    );

    expect(first).toBe(repeated);
    expect(first).not.toBe(otherWorker);
    expect(first.length).toBeLessThanOrEqual(63);
    expect(first).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
    expect(buildManagedWorkerResourceName('worker', 'kv', 'cache', 18)).toHaveLength(18);
    expect(() => buildManagedWorkerResourceName('worker', 'kv', 'cache', 17))
      .toThrow(/maximum length of at least 18/);

    const longPrefix = `worker-${'x'.repeat(80)}`;
    const d1First = buildManagedD1DatabaseName(`${longPrefix}-one`, 'auth');
    const d1Second = buildManagedD1DatabaseName(`${longPrefix}-two`, 'auth');
    const r2First = buildManagedR2BucketName(`${longPrefix}-one`);
    const r2Second = buildManagedR2BucketName(`${longPrefix}-two`);
    expect(d1First).not.toBe(d1Second);
    expect(r2First).not.toBe(r2Second);
    for (const name of [d1First, d1Second, r2First, r2Second]) {
      expect(name).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
      expect(name.length).toBeLessThanOrEqual(63);
    }
  });

  it('fails closed when a previous deploy manifest belongs to a different Worker identity', () => {
    const manifest = manifestWithResource({
      type: 'd1_database',
      name: 'auth',
      binding: 'DB',
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }, 'worker-before-rename');

    expect(() => assertWorkerIdentityContinuity(
      manifest,
      'worker-after-rename',
    )).toThrow(/separate Durable Object storage/);
  });

  it('fails closed when a previous deploy manifest belongs to a different Cloudflare account', () => {
    const manifest = manifestWithResource({ type: 'r2_bucket', name: 'storage' });

    expect(() => assertCloudflareAccountContinuity(
      manifest,
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    )).toThrow(/separate Worker, Durable Object, and managed resource storage/);
  });

  it('allows first deploys and unchanged Cloudflare accounts', () => {
    expect(() => assertCloudflareAccountContinuity(
      null,
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    )).not.toThrow();
    expect(() => assertCloudflareAccountContinuity(
      manifestWithResource({ type: 'kv_namespace', name: 'cache' }),
      '9DEF174E0C9C444685B8C773D076CE4B',
    )).not.toThrow();
  });

  it('allows first deploys and unchanged Worker identities', () => {
    expect(() => assertWorkerIdentityContinuity(null, 'worker-alpha')).not.toThrow();
    expect(() => assertWorkerIdentityContinuity(
      manifestWithResource({ type: 'r2_bucket', name: 'storage' }, 'worker-alpha'),
      'WORKER-ALPHA',
    )).not.toThrow();
  });

  it('treats only a missing deploy manifest as first deploy and fails closed on corruption', () => {
    expect(readCloudflareDeployManifest(tmpDir)).toBeNull();
    const stateDir = join(tmpDir, '.flarebase');
    const manifestPath = join(stateDir, 'cloudflare-deploy-manifest.json');
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(manifestPath, '{not-json');
    expect(() => readCloudflareDeployManifest(tmpDir)).toThrow(
      /manifest is invalid.*Restore a valid copy.*intentionally accept a first deploy/is,
    );

    writeFileSync(manifestPath, JSON.stringify({ version: 2, accountId: 42 }));
    expect(() => readCloudflareDeployManifest(tmpDir)).toThrow(/manifest is invalid/i);

    const valid = manifestWithResource({
      type: 'r2_bucket',
      name: 'storage',
      binding: 'STORAGE',
      id: 'storage',
      managed: false,
      source: 'existing',
    });
    for (const corrupted of [
      { ...valid, version: 3 },
      { ...valid, worker: { name: '', url: valid.worker.url } },
      { ...valid, resources: [{ ...valid.resources[0], managed: 'false' }] },
      { ...valid, resources: [{ ...valid.resources[0], source: 'guessed' }] },
      { ...valid, resources: [{ ...valid.resources[0], managed: undefined }] },
      { ...valid, resources: [{ ...valid.resources[0], source: undefined }] },
      { ...valid, resources: [{ ...valid.resources[0], id: undefined }] },
      { ...valid, resources: [{ ...valid.resources[0], managed: true, source: 'manual' }] },
      { ...valid, resources: [{ ...valid.resources[0], managed: false, source: 'created' }] },
      { ...valid, resources: [{ type: 'r2_bucket', name: '' }] },
    ]) {
      writeFileSync(manifestPath, JSON.stringify(corrupted));
      expect(() => readCloudflareDeployManifest(tmpDir)).toThrow(/manifest is invalid/i);
    }

    writeFileSync(manifestPath, `${JSON.stringify(valid)}${' '.repeat(4 * 1024 * 1024)}`);
    expect(() => readCloudflareDeployManifest(tmpDir)).toThrow(/manifest is invalid/i);
  });

  it('replaces deploy manifests atomically with private permissions and no stale temp file', () => {
    const first = manifestWithResource({
      type: 'kv_namespace',
      name: 'cache',
      binding: 'CACHE_KV',
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      managed: true,
      source: 'created',
    }, 'worker-one');
    const second = manifestWithResource({
      type: 'kv_namespace',
      name: 'cache',
      binding: 'CACHE_KV',
      id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      managed: true,
      source: 'created',
    }, 'worker-two');
    const manifestPath = writeCloudflareDeployManifest(tmpDir, first);
    writeCloudflareDeployManifest(tmpDir, second);

    expect(readCloudflareDeployManifest(tmpDir)).toMatchObject(second);
    expect(readdirSync(join(tmpDir, '.flarebase')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    if (process.platform !== 'win32') {
      expect(statSync(manifestPath).mode & 0o077).toBe(0);
    }
  });

  it('never persists a stale FLAREBASE_URL as deploy-manifest authority', () => {
    const previous = process.env.FLAREBASE_URL;
    process.env.FLAREBASE_URL = 'https://unrelated-worker.example.test';
    writeFileSync(join(tmpDir, 'wrangler.toml'), 'name = "worker-one"\n');
    try {
      expect(resolveDeployedWorkerUrl(tmpDir, 'deploy completed without a URL')).toBe('');
      expect(resolveDeployedWorkerUrl(
        tmpDir,
        'Published at https://worker-one.owner.workers.dev',
      )).toBe('https://worker-one.owner.workers.dev');
      for (const unprovenOutput of [
        'Published at https://worker-two.owner.workers.dev',
        'Published at https://worker-one.example.test',
        'Published at http://worker-one.owner.workers.dev',
        'Published at https://worker-one.owner.workers.dev/admin',
        'Published at https://worker-one.owner.workers.dev?preview=1',
      ]) {
        const resolved = resolveDeployedWorkerUrl(tmpDir, unprovenOutput);
        expect(resolved).toBe('');
        expect(() => assertReleasePostDeployWorkerUrl({ release: true }, resolved))
          .toThrow(/post-deploy verification were not run/i);
      }
    } finally {
      if (previous === undefined) delete process.env.FLAREBASE_URL;
      else process.env.FLAREBASE_URL = previous;
    }
  });

  it('does not inject .env.release plaintext into deploy-generated config or bundled config', { timeout: 30_000 }, () => {
    const envKey = 'FLAREBASE_DEPLOY_SECRET_SENTINEL';
    const sentinel = 'deploy-release-secret-sentinel-7d67f0f4';
    const previous = process.env[envKey];
    writeFileSync(
      join(tmpDir, 'flarebase.config.ts'),
      `export default {
  release: true,
  runtimeSecretValue: process.env.${envKey},
};\n`,
    );
    writeFileSync(join(tmpDir, '.env.release'), `${envKey}=${sentinel}\n`);
    process.env[envKey] = sentinel;

    try {
      const bundle = createDeployAppBundle(
        tmpDir,
        join('.flarebase', 'targets', 'deploy-secret-safety'),
      );
      const generatedConfig = readFileSync(
        join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'src', 'generated-config.ts'),
        'utf8',
      );
      const bundledConfig = readFileSync(
        join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'config', 'flarebase.config.bundle.js'),
        'utf8',
      );

      expect(generatedConfig).not.toContain(sentinel);
      expect(generatedConfig).not.toContain('const injectedEnv =');
      expect(bundledConfig).not.toContain(sentinel);
      expect(JSON.stringify(bundle.manifest)).not.toContain(sentinel);
      expect(existsSync(join(bundle.outputDir, '.env.release'))).toBe(false);
      expect(findSentinelInSmallRegularFiles(bundle.outputDir, sentinel)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env[envKey];
      else process.env[envKey] = previous;
    }
  });

  it('fails a release after publish when Wrangler cannot prove the verification URL', () => {
    expect(() => assertReleasePostDeployWorkerUrl({ release: true }, '')).toThrow(
      /Worker deploy succeeded.*Bootstrap admin and post-deploy verification were not run/is,
    );
    expect(() => assertReleasePostDeployWorkerUrl(
      { release: true },
      'https://synthetic-worker.owner.workers.dev',
    )).not.toThrow();
    expect(() => assertReleasePostDeployWorkerUrl({ release: false }, '')).not.toThrow();
  });

  it('validates every Wrangler list as an array with resource-specific fields', () => {
    expect(parseKvNamespaceListOutput(JSON.stringify([
      { title: 'synthetic-cache', id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    ]))).toHaveLength(1);
    expect(parseD1DatabaseListOutput(JSON.stringify([
      { name: 'synthetic-db', uuid: '11111111-2222-4333-8444-555555555555' },
    ]))).toHaveLength(1);

    expect(() => parseKvNamespaceListOutput('0')).toThrow(/KV namespace list shape/i);
    expect(() => parseD1DatabaseListOutput('{}')).toThrow(/D1 database list shape/i);
  });

  it('guards against any future provisioning path returning partial binding coverage', () => {
    expect(() => assertRequiredBindingCoverage(
      'synthetic',
      ['FIRST_BINDING', 'SECOND_BINDING'],
      [{ binding: 'FIRST_BINDING' }],
    )).toThrow(/SECOND_BINDING.*Deployment aborted/i);
  });
});

describe('verifyBootstrapAdminDomain', () => {
  const accountId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const origin = new URL('https://api.example.test');
  const domain = { hostname: origin.hostname, service: 'test-worker', environment: 'production', enabled: true };

  afterEach(() => vi.unstubAllGlobals());

  it('checks Cloudflare in the authenticated account before using the custom origin', async () => {
    const fetchMock = vi.fn(async () => Response.json({ success: true, result: [domain] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(verifyBootstrapAdminDomain(origin, accountId, 'test-worker', 'test-token'))
      .resolves.toBe(origin.origin);
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains?hostname=api.example.test&service=test-worker`,
      expect.objectContaining({ redirect: 'error', headers: { Authorization: 'Bearer test-token' } }),
    );
  });

  it.each([
    { hostname: 'other.example.test' },
    { service: 'other-worker' },
    { environment: 'preview' },
    { enabled: false },
  ])('rejects an attachment with %o', async (override) => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ success: true, result: [{ ...domain, ...override }] })));
    await expect(verifyBootstrapAdminDomain(origin, accountId, 'test-worker', 'test-token'))
      .rejects.toThrow(/did not confirm/);
  });
});

describe('resolveAdminUrlFromRuntime', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns null when runtime reports no admin dashboard', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ name: 'FlareBase API', docs: '/openapi.json', admin: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await expect(resolveAdminUrlFromRuntime('https://example.workers.dev')).resolves.toBeNull();
  });

  it('resolves relative admin URL from runtime payload', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ admin: '/admin' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await expect(resolveAdminUrlFromRuntime('https://example.workers.dev')).resolves.toBe(
      'https://example.workers.dev/admin',
    );
  });

  it('uses redirect location when runtime sends one', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: 'https://admin.example.com',
        },
      })) as typeof fetch;

    await expect(resolveAdminUrlFromRuntime('https://example.workers.dev')).resolves.toBe(
      'https://admin.example.com/',
    );
  });
});

describe('resolveReleaseSecretVars', () => {
  it('does not forward the Docker volume identity to Cloudflare', () => {
    writeFileSync(join(tmpDir, '.env.release'), [
      `FLAREBASE_DOCKER_DEPLOYMENT_ID=${'a'.repeat(32)}`,
      'UNCHANGED=value-from-file',
    ].join('\n'));
    expect(resolveReleaseSecretVars(tmpDir)).toEqual({ UNCHANGED: 'value-from-file' });
  });

  it('prefers explicit shell env over .env.release values for matching keys', () => {
    const envPath = join(tmpDir, '.env.release');
    writeFileSync(envPath, [
      'MOCK_SERVER_URL=https://old-tunnel.example.com',
      'FLAREBASE_EMAIL_API_KEY=old-email-key',
      'UNCHANGED=value-from-file',
    ].join('\n'));

    const previousMock = process.env.MOCK_SERVER_URL;
    const previousEmail = process.env.FLAREBASE_EMAIL_API_KEY;
    process.env.MOCK_SERVER_URL = 'https://new-tunnel.example.com';
    process.env.FLAREBASE_EMAIL_API_KEY = 'new-email-key';

    try {
      expect(resolveReleaseSecretVars(tmpDir)).toEqual({
        MOCK_SERVER_URL: 'https://new-tunnel.example.com',
        FLAREBASE_EMAIL_API_KEY: 'new-email-key',
        UNCHANGED: 'value-from-file',
      });
    } finally {
      if (previousMock === undefined) delete process.env.MOCK_SERVER_URL;
      else process.env.MOCK_SERVER_URL = previousMock;
      if (previousEmail === undefined) delete process.env.FLAREBASE_EMAIL_API_KEY;
      else process.env.FLAREBASE_EMAIL_API_KEY = previousEmail;
    }
  });

  it('rejects test selectors and the CLI-owned runtime mode in .env.release', () => {
    writeFileSync(join(tmpDir, '.env.release'), [
      'FLAREBASE_USE_TEST_CONFIG=1',
      'NODE_ENV=test',
      'FLAREBASE_RUNTIME_MODE=self-hosted',
    ].join('\n'));

    expect(() => resolveReleaseSecretVars(tmpDir)).toThrow(
      /FLAREBASE_USE_TEST_CONFIG, NODE_ENV, FLAREBASE_RUNTIME_MODE/i,
    );
  });

  it('rejects deploy-only credentials in .env.release before secret preparation', () => {
    writeFileSync(join(tmpDir, '.env.release'), [
      'SAFE_APPLICATION_SECRET=synthetic',
      'GITHUB_TOKEN=must-stay-with-cli',
    ].join('\n'));

    expect(() => resolveReleaseSecretVars(tmpDir)).toThrow(
      /deploy\/control credential.*GITHUB_TOKEN/i,
    );
  });
});

describe('collectAuthEnvWarnings', () => {
  it('warns when a provider is enabled only in development', () => {
    writeFileSync(join(tmpDir, '.env.development'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google,discord',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_ID=gid',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=gsecret',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_ID=did',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_SECRET=dsecret',
      '',
    ].join('\n'));
    writeFileSync(join(tmpDir, '.env.release'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_ID=rgid',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=rgsecret',
      '',
    ].join('\n'));

    expect(collectAuthEnvWarnings(tmpDir)).toEqual(expect.arrayContaining([
      expect.stringContaining('OAuth provider(s) enabled in Development but not Release: discord'),
    ]));
  });

  it('warns when a release-enabled provider is missing required secrets', () => {
    writeFileSync(join(tmpDir, '.env.release'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google,discord,oidc:custom',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_ID=rgid',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=rgsecret',
      'FLAREBASE_OIDC_CUSTOM_CLIENT_ID=oidc-id',
      'FLAREBASE_OIDC_CUSTOM_CLIENT_SECRET=oidc-secret',
      '',
    ].join('\n'));

    expect(collectAuthEnvWarnings(tmpDir)).toEqual(expect.arrayContaining([
      expect.stringContaining(
        'Release OAuth provider(s) are enabled but missing required secrets in .env.release: discord (clientId, clientSecret); oidc:custom (issuer).',
      ),
    ]));
  });
});

describe('auth release sync helpers', () => {
  it('inspects provider mismatches and marks copyable ones', () => {
    writeFileSync(join(tmpDir, '.env.development'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google,discord',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_ID=gid',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=gsecret',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_ID=did',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_SECRET=dsecret',
      '',
    ].join('\n'));
    writeFileSync(join(tmpDir, '.env.release'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_ID=rgid',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=rgsecret',
      '',
    ].join('\n'));

    expect(inspectAuthEnv(tmpDir)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        provider: 'discord',
        devEnabled: true,
        releaseEnabled: false,
        canCopyToRelease: true,
      }),
    ]));
  });

  it('copies a development-only provider into .env.release without overwriting existing release values', () => {
    writeFileSync(join(tmpDir, '.env.development'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=discord',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_ID=did',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_SECRET=dsecret',
      '',
    ].join('\n'));
    writeFileSync(join(tmpDir, '.env.release'), [
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=',
      'FLAREBASE_OAUTH_DISCORD_CLIENT_ID=release-did',
      '',
    ].join('\n'));

    const discordInspection = inspectAuthEnv(tmpDir).find((entry) => entry.provider === 'discord');
    expect(discordInspection).toBeTruthy();

    const result = copyDevelopmentAuthProviderToRelease(tmpDir, discordInspection!);
    expect(result).toEqual({
      enabledInRelease: true,
      copiedFields: ['clientSecret'],
    });

    const releaseEnv = readFileSync(join(tmpDir, '.env.release'), 'utf-8');
    expect(releaseEnv).toContain('FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=discord');
    expect(releaseEnv).toContain('FLAREBASE_OAUTH_DISCORD_CLIENT_ID=release-did');
    expect(releaseEnv).toContain('FLAREBASE_OAUTH_DISCORD_CLIENT_SECRET=dsecret');
  });
});

// ======================================================================
// 2. validateConfig — Inline Service Key warning
// ======================================================================

describe('validateConfig — Inline Service Key warning', () => {
  it('warns when config has inline secretSource keys', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'local-dev',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'inline',
              inlineSecret: 'sk_test',
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('local-dev');
    expect(warnings[0]).toContain("secretSource: 'inline'");
    expect(warnings[0]).toContain('dashboard');
    expect(errors).toHaveLength(0);
  });

  it('no warning when all keys use dashboard secretSource', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'prod-key',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_PROD',
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it('warns for multiple inline keys — lists all kids', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'dev1',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'inline',
              inlineSecret: 'sk1',
            },
            {
              kid: 'prod',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SK_PROD',
            },
            {
              kid: 'dev2',
              tier: 'scoped',
              scopes: ['kv:*'],
              secretSource: 'inline',
              inlineSecret: 'sk2',
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('dev1');
    expect(warnings[0]).toContain('dev2');
    // 'prod' key should not be listed (it uses 'dashboard')
    // Note: we check for the kid format '[dev1, dev2]' to avoid matching 'production' in the message
    expect(warnings[0]).toMatch(/\[dev1, dev2\]/);
    expect(warnings[0]).not.toMatch(/\bprod\b/);
  });

  it('no warning when serviceKeys is absent', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
      },
      warnings,
      errors,
    );

    expect(warnings).toHaveLength(0);
  });

  it('no warning when serviceKeys.keys is empty', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: { keys: [] },
      },
      warnings,
      errors,
    );

    expect(warnings).toHaveLength(0);
  });

  it('errors when a service key kid contains underscores', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'local_dev',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_LOCAL',
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('local_dev');
    expect(errors[0]).toContain('Underscore is reserved');
  });

  it('errors when service key kids are duplicated', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'backend',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_BACKEND',
            },
            {
              kid: 'backend',
              tier: 'scoped',
              scopes: ['db:table:posts:read'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_ANALYTICS',
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Duplicate Service Key kid 'backend'");
  });

  it('errors when dashboard keys omit secretRef', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'backend',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('requires a non-empty secretRef');
  });

  it('warns when every root-tier key is request-scoped', () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    validateConfig(
      {
        release: true,
        serviceKeys: {
          keys: [
            {
              kid: 'tenant-root',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_TENANT',
              constraints: { tenant: 'workspace-123' },
            },
            {
              kid: 'ip-root',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_IP',
              constraints: { ipCidr: ['10.0.0.0/8'] },
            },
          ],
        },
      },
      warnings,
      errors,
    );

    expect(errors).toHaveLength(0);
    expect(warnings.some((warning) => warning.includes('All root-tier Service Keys are request-scoped'))).toBe(true);
  });
});

// ======================================================================
// 3. scanFunctions
// ======================================================================

describe('scanFunctions', () => {
  it('finds .ts files in flat directory', () => {
    const functionsDir = join(tmpDir, 'functions');
    mkdirSync(functionsDir);
    writeFileSync(join(functionsDir, 'onUserCreated.ts'), 'export default {}');
    writeFileSync(join(functionsDir, 'onPostPublished.ts'), 'export default {}');

    const results = scanFunctions(functionsDir);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.name).sort()).toEqual(['onPostPublished', 'onUserCreated']);
  });

  it('finds .ts files in nested directories', () => {
    const functionsDir = join(tmpDir, 'functions');
    mkdirSync(join(functionsDir, 'auth'), { recursive: true });
    writeFileSync(join(functionsDir, 'auth', 'onLogin.ts'), 'export default {}');
    writeFileSync(join(functionsDir, 'setup.ts'), 'export default {}');

    const results = scanFunctions(functionsDir);
    expect(results).toHaveLength(2);
    expect(results.find((r) => r.name === 'auth/onLogin')?.relativePath).toBe('auth/onLogin.ts');
  });

  it('skips files starting with underscore', () => {
    const functionsDir = join(tmpDir, 'functions');
    mkdirSync(functionsDir);
    writeFileSync(join(functionsDir, '_helper.ts'), 'export default {}');
    writeFileSync(join(functionsDir, 'onEvent.ts'), 'export default {}');

    const results = scanFunctions(functionsDir);
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('onEvent');
  });

  it('skips non-.ts files', () => {
    const functionsDir = join(tmpDir, 'functions');
    mkdirSync(functionsDir);
    writeFileSync(join(functionsDir, 'readme.md'), '# README');
    writeFileSync(join(functionsDir, 'config.json'), '{}');
    writeFileSync(join(functionsDir, 'onEvent.ts'), 'export default {}');

    const results = scanFunctions(functionsDir);
    expect(results).toHaveLength(1);
  });

  it('returns empty array for empty directory', () => {
    const functionsDir = join(tmpDir, 'functions');
    mkdirSync(functionsDir);

    const results = scanFunctions(functionsDir);
    expect(results).toHaveLength(0);
  });

  it('uses forward slashes in relative paths (cross-platform)', () => {
    const functionsDir = join(tmpDir, 'functions');
    mkdirSync(join(functionsDir, 'deep', 'nested'), { recursive: true });
    writeFileSync(join(functionsDir, 'deep', 'nested', 'handler.ts'), 'export default {}');

    const results = scanFunctions(functionsDir);
    expect(results[0].relativePath).toBe('deep/nested/handler.ts');
    expect(results[0].relativePath).not.toContain('\\');
  });
});

// ======================================================================
// 4. generateFunctionRegistry
// ======================================================================

describe('generateFunctionRegistry', () => {
  it('generates registry file with imports and registrations', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    const functions = [
      {
        name: 'onUserCreated',
        relativePath: 'onUserCreated.ts',
        methods: [],
        hasDefaultExport: true,
        isMiddleware: false,
      },
      {
        name: 'onPostPublished',
        relativePath: 'onPostPublished.ts',
        methods: [],
        hasDefaultExport: true,
        isMiddleware: false,
      },
    ];

    generateFunctionRegistry(functions, outputPath);

    expect(existsSync(outputPath)).toBe(true);
    const content = readFileSync(outputPath, 'utf-8');

    expect(content).toContain('Auto-generated function registry');
    expect(content).toMatch(
      /import onUserCreated_module from '\.\.\/(?:\.\.\/)*functions\/onUserCreated\.ts'/,
    );
    expect(content).toMatch(
      /import onPostPublished_module from '\.\.\/(?:\.\.\/)*functions\/onPostPublished\.ts'/,
    );
    expect(content).toContain("registerFunction('onUserCreated', wrapMethodExport(onUserCreated_module, '*'));");
    expect(content).toContain("registerFunction('onPostPublished', wrapMethodExport(onPostPublished_module, '*'));");
    expect(content).toContain("import { parseConfig } from './lib/runtime-config.js'");
    expect(content).toContain('const keepBundled = [config, registerMiddleware, RoomsDO];');
    expect(content).toContain('registerPluginFunctions(parseConfig().plugins);');
    expect(content).toContain('export function initFunctionRegistry()');
  });

  it('generates empty registry for no functions', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    generateFunctionRegistry([], outputPath);

    const content = readFileSync(outputPath, 'utf-8');
    expect(content).toContain('initFunctionRegistry');
    // No user function imports — only plugin registration boilerplate
    expect(content).not.toMatch(/from '\.\.\/(?:\.\.\/)*functions\//);
  });

  it('wires module-level trigger metadata for method exports', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    const functions = [
      {
        name: 'custom-alias',
        relativePath: 'custom-alias.ts',
        methods: ['GET'],
        hasDefaultExport: false,
        hasTriggerExport: true,
        isMiddleware: false,
      },
    ];

    generateFunctionRegistry(functions, outputPath);

    const content = readFileSync(outputPath, 'utf-8');
    expect(content).toMatch(
      /import \* as custom_alias_module from '\.\.\/(?:\.\.\/)*functions\/custom-alias\.ts'/,
    );
    expect(content).toContain(
      "registerFunction('custom-alias', wrapMethodExport(custom_alias_module.GET, 'GET', custom_alias_module.trigger));",
    );
  });

  it('does not reference module.trigger when a file has no trigger export', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    const functions = [
      {
        name: 'echo',
        relativePath: 'echo.ts',
        methods: ['GET'],
        hasDefaultExport: false,
        hasTriggerExport: false,
        isMiddleware: false,
      },
    ];

    generateFunctionRegistry(functions, outputPath);

    const content = readFileSync(outputPath, 'utf-8');
    expect(content).toContain("registerFunction('echo', wrapMethodExport(echo_module.GET, 'GET'));");
    expect(content).not.toContain("echo_module.trigger");
  });

  it('handles nested function paths', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    const functions = [
      {
        name: 'auth/onLogin',
        relativePath: 'auth/onLogin.ts',
        methods: [],
        hasDefaultExport: true,
        isMiddleware: false,
      },
    ];

    generateFunctionRegistry(functions, outputPath);

    const content = readFileSync(outputPath, 'utf-8');
    expect(content).toMatch(
      /import auth_onLogin_module from '\.\.\/(?:\.\.\/)*functions\/auth\/onLogin\.ts'/,
    );
  });

  it('sanitizes function names with special characters', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    const functions = [
      {
        name: 'on-user-created',
        relativePath: 'on-user-created.ts',
        methods: [],
        hasDefaultExport: true,
        isMiddleware: false,
      },
    ];

    generateFunctionRegistry(functions, outputPath);

    const content = readFileSync(outputPath, 'utf-8');
    expect(content).toContain('import on_user_created_module');
    expect(content).toContain("registerFunction('on-user-created'");
  });

  it('creates output directory if it does not exist', () => {
    const outputPath = join(tmpDir, 'deep', 'nested', 'src', '_functions-registry.ts');

    generateFunctionRegistry([], outputPath);

    expect(existsSync(outputPath)).toBe(true);
  });


  it('supports runtime-scaffold config imports for deploy/dev registries', () => {
    const outputPath = join(tmpDir, 'src', '_functions-registry.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });

    generateFunctionRegistry([], outputPath, { configImportPath: './generated-config.js' });

    const content = readFileSync(outputPath, 'utf-8');
    expect(content).toContain("import config from './generated-config.js'");
  });
});

// ======================================================================
// 5. Flat plugin configuration
// ======================================================================

it('rejects explicitly configured database bindings at deploy validation', () => {
  const errors: string[] = [];
  validateConfig({ d1: { old: { binding: 'OLD' } } }, [], errors);
  expect(errors).toContainEqual(expect.stringContaining('config.d1 has been removed'));
});

// ======================================================================
// 6. generateTempWranglerToml
// ======================================================================

const {
  generateTempWranglerToml,
  parseWranglerJsonOutput,
  dedupeManifestResources,
} = _internals;

describe('generateTempWranglerToml', () => {
  it('adds the Cloudflare send_email binding required by release config', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    expect(resolveCloudflareEmailBinding({
      release: true,
      email: { provider: 'cloudflare', from: 'noreply@example.com' },
    })).toBe('EMAIL');
    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      sendEmailBinding: 'EMAIL',
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[[send_email]]');
    expect(content).toContain('name = "EMAIL"');
    expect((content.match(/\[\[send_email\]\]/g) || [])).toHaveLength(1);
    rmSync(result!);
  });

  it('preserves an existing matching send_email block and its destination restrictions', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, [
      'name = "my-worker"',
      '',
      '[[send_email]]',
      'name = "TRANSACTIONAL_EMAIL"',
      'allowed_destination_addresses = ["synthetic@example.com"]',
    ].join('\n'));

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      sendEmailBinding: 'TRANSACTIONAL_EMAIL',
    });
    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect((content.match(/\[\[send_email\]\]/g) || [])).toHaveLength(1);
    expect(content).toContain('allowed_destination_addresses = ["synthetic@example.com"]');
    rmSync(result!);
  });

  it('rejects unsafe or reserved Cloudflare email binding names before TOML generation', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    expect(() => resolveCloudflareEmailBinding({
      email: { provider: 'cloudflare', binding: 'EMAIL\n[[d1_databases]]' },
    })).toThrow(/must be a JavaScript identifier/i);
    expect(() => resolveCloudflareEmailBinding({
      email: { provider: 'cloudflare', binding: 'FLAREBASE_CONFIG' },
    })).toThrow(/reserved for FlareBase runtime integrity/i);
    expect(() => generateTempWranglerToml(wranglerPath, {
      bindings: [],
      sendEmailBinding: 'EMAIL-WITH-DASH',
    })).toThrow(/invalid.*JavaScript identifier/i);
  });

  it('rejects protected hosted runtime names from source Wrangler vars', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, [
      'name = "my-worker"',
      '',
      '[vars]',
      'SAFE_PUBLIC_VALUE = "kept"',
      'FLAREBASE_TEST = "1"',
      'FLAREBASE_EMAIL_API_URL = "https://sink.example.test"',
      'FLAREBASE_DEV_SIDECAR_PORT = "8788"',
    ].join('\n'));

    expect(() => generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'cloudflare',
    })).toThrow(/wrangler\.toml.*FLAREBASE_TEST, FLAREBASE_EMAIL_API_URL, FLAREBASE_DEV_SIDECAR_PORT/i);

    for (const content of [
      'name = "my-worker"\nenv.production.vars.FLAREBASE_SMS_API_URL = "https://sink.example.test"\n',
      'name = "my-worker"\n["env"."production"."vars"]\n"FLAREBASE_SMS_API_URL" = "https://sink.example.test"\n',
      'name = "my-worker"\nenv = { production = { vars = { FLAREBASE_SMS_API_URL = "https://sink.example.test" } } }\n',
    ]) {
      writeFileSync(wranglerPath, content);
      expect(() => generateTempWranglerToml(wranglerPath, {
        bindings: [],
        runtimeMode: 'cloudflare',
      })).toThrow(/FLAREBASE_SMS_API_URL/i);
    }
  });

  it('rejects CLI-owned compile selectors from source Wrangler vars and defines', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    for (const selector of ['FLAREBASE_TEST_BUILD', 'FLAREBASE_LOCAL_DEV_BUILD']) {
      for (const content of [
        ['name = "my-worker"', '[vars]', `${selector} = "true"`].join('\n'),
        ['name = "my-worker"', '[define]', `${selector} = "true"`].join('\n'),
        ['name = "my-worker"', '[env.production.define]', `${selector} = "true"`].join('\n'),
        `name = "my-worker"\ndefine = { ${selector} = "true" }\n`,
        `name = "my-worker"\n["env"."production"."define"]\n"${selector}" = "true"\n`,
        `name = "my-worker"\n"env"."production"."define"."${selector}" = "true"\n`,
        `name = "my-worker"\nenv.production.define = { "${selector}" = "true" }\n`,
        `name = "my-worker"\nenv = { production = { define = { "${selector}" = "true" } } }\n`,
      ]) {
        writeFileSync(wranglerPath, content);
        expect(() => generateTempWranglerToml(wranglerPath, {
          bindings: [],
          runtimeMode: 'cloudflare',
        })).toThrow(new RegExp(selector));
      }
    }

    writeFileSync(
      wranglerPath,
      'name = "my-worker"\ndefine = { SAFE_TEXT = "FLAREBASE_LOCAL_DEV_BUILD = true" }\n',
    );
    const safeResult = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'cloudflare',
    });
    expect(safeResult).not.toBeNull();
    rmSync(safeResult!);
  });

  it('owns the runtime mode variable without clobbering other root vars', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[vars]',
        'EXISTING = "kept"',
        'FLAREBASE_RUNTIME_MODE = "self-hosted"',
        '',
        '[assets]',
        'directory = "./public"',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'cloudflare',
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('EXISTING = "kept"');
    expect(content).toContain('FLAREBASE_RUNTIME_MODE = "cloudflare"');
    expect(content).not.toContain('FLAREBASE_RUNTIME_MODE = "self-hosted"');
    expect(content.match(/FLAREBASE_RUNTIME_MODE/g)).toHaveLength(1);
    rmSync(result!);
  });

  it('adds process-env compatibility required for hosted Worker secrets exactly once', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, [
      'name = "my-worker"',
      'compatibility_date = "2025-02-10"',
      'compatibility_flags = ["nodejs_compat"]',
    ].join('\n'));

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'cloudflare',
      requiredCompatibilityFlags: [
        'nodejs_compat',
        'nodejs_compat_populate_process_env',
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect((content.match(/nodejs_compat_populate_process_env/g) || [])).toHaveLength(1);
    expect((content.match(/"nodejs_compat"/g) || [])).toHaveLength(1);
    rmSync(result!);
  });

  it('adds every mandatory self-host runtime binding to a minimal custom Wrangler source', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'self-hosted',
      ensureSelfHostRuntimeBindings: true,
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    for (const [binding, className] of [
      ['AUTH', 'AuthDO'],
      ['DATABASE_LIVE', 'DatabaseLiveDO'],
      ['ROOMS', 'RoomsDO'],
      ['LOGS', 'LogsDO'],
    ]) {
      expect.soft(content.match(new RegExp(`name = "${binding}"`, 'g')) ?? []).toHaveLength(1);
      expect.soft(content).toContain(`class_name = "${className}"`);
      expect.soft(content).toContain(`"${className}"`);
    }
    expect(content).not.toMatch(/DatabaseDO|name = "DATABASE"/);
    expect.soft(content.match(/binding = "KV"/g) ?? []).toHaveLength(1);
    expect.soft(content).toContain('id = "local"');
    expect.soft(content.match(/binding = "STORAGE"/g) ?? []).toHaveLength(1);
    expect.soft(content).toContain('bucket_name = "');
    rmSync(result!);
  });

  it('rejects retired DatabaseDO declarations before emitting a self-host deploy config', () => {
    const base = 'name = "sample"\nmain = "src/index.ts"\n';
    const retiredBinding = '[durable_objects]\nbindings = [{ name = "DATABASE", class_name = "DatabaseDO" }]\n';
    const retiredMigration = '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["DatabaseDO"]\n';
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    for (const declaration of [retiredBinding, retiredMigration]) {
      writeFileSync(wranglerPath, base + declaration);
      expect(() => generateTempWranglerToml(wranglerPath, {
        bindings: [],
        runtimeMode: 'self-hosted',
        ensureSelfHostRuntimeBindings: true,
      })).toThrow(/DatabaseDO is retired/);
      expect(readFileSync(wranglerPath, 'utf8')).toBe(base + declaration);
    }
  });

  it('preserves compatible explicit self-host runtime resource identities exactly once', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, [
      'name = "my-worker"',
      '',
      '[durable_objects]',
      'bindings = [',
      '  { name = "AUTH", class_name = "AuthDO" },',
      '  { name = "DATABASE_LIVE", class_name = "DatabaseLiveDO" },',
      '  { name = "ROOMS", class_name = "RoomsDO" },',
      '  { name = "LOGS", class_name = "LogsDO" },',
      ']',
      '',
      '[[migrations]]',
      'tag = "custom-core-v7"',
      'new_sqlite_classes = ["AuthDO", "DatabaseLiveDO", "RoomsDO", "LogsDO"]',
      '',
      '[[kv_namespaces]]',
      'binding = "KV"',
      'id = "custom-kv-id"',
      '',
      '[[r2_buckets]]',
      'binding = "STORAGE"',
      'bucket_name = "custom-storage-bucket"',
    ].join('\n'));

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'self-hosted',
      ensureSelfHostRuntimeBindings: true,
    });
    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content.match(/name = "DATABASE_LIVE"/g) ?? []).toHaveLength(1);
    expect(content.match(/binding = "KV"/g) ?? []).toHaveLength(1);
    expect(content.match(/binding = "STORAGE"/g) ?? []).toHaveLength(1);
    expect(content).toContain('id = "custom-kv-id"');
    expect(content).toContain('bucket_name = "custom-storage-bucket"');
    expect(content).toContain('tag = "custom-core-v7"');
    rmSync(result!);
  });

  it.each([
    [
      'wrong class',
      [
        'name = "my-worker"',
        '[durable_objects]',
        'bindings = [{ name = "DATABASE_LIVE", class_name = "WrongDO" }]',
      ].join('\n'),
    ],
    [
      'duplicate declaration',
      [
        'name = "my-worker"',
        '[durable_objects]',
        'bindings = [',
        '  { name = "DATABASE_LIVE", class_name = "DatabaseLiveDO" },',
        '  { name = "DATABASE_LIVE", class_name = "DatabaseLiveDO" },',
        ']',
      ].join('\n'),
    ],
    [
      'wrong resource type',
      [
        'name = "my-worker"',
        '[[kv_namespaces]]',
        'binding = "DATABASE_LIVE"',
        'id = "wrong-type"',
      ].join('\n'),
    ],
  ])('rejects a reserved self-host binding %s before artifact generation', (_label, source) => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, source);

    expect(() => generateTempWranglerToml(wranglerPath, {
      bindings: [],
      runtimeMode: 'self-hosted',
      ensureSelfHostRuntimeBindings: true,
    })).toThrow(/reserved self-host binding.*DATABASE_LIVE/i);
  });

  it('injects FlareBase assets when no assets block is present', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, { bindings: [] });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[assets]');
    expect(content).toContain('directory = ".flarebase/runtime/server/app-assets"');
    expect(content).toContain('binding = "ASSETS"');
    expect(content).toContain('run_worker_first = true');

    rmSync(result!);
  });

  it('leaves unrelated custom assets blocks untouched when no other changes are needed', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[assets]',
        'directory = "./public"',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, { bindings: [] });

    expect(result).toBeNull();
  });

  it('forces worker-first routing for FlareBase assets blocks even without extra bindings', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[assets]',
        'directory = ".flarebase/runtime/server/admin-build"',
        'binding = "ASSETS"',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, { bindings: [] });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[assets]');
    expect(content).toContain('directory = ".flarebase/runtime/server/app-assets"');
    expect(content).toContain('run_worker_first = true');

    rmSync(result!);
  });

  it('rewrites disabled worker-first routing for FlareBase assets blocks', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[assets]',
        'directory = ".flarebase/runtime/server/admin-build"',
        'binding = "ASSETS"',
        'run_worker_first = false',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, { bindings: [] });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('directory = ".flarebase/runtime/server/app-assets"');
    expect(content).toContain('run_worker_first = true');
    expect(content).not.toContain('run_worker_first = false');

    rmSync(result!);
  });

  it('generates temp toml with KV binding', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'cache', binding: 'CACHE_KV', id: 'abc123' },
      ],
    });

    expect(result).not.toBeNull();
    expect(result).toContain(join(tmpDir, '.wrangler.generated.'));
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('name = "my-worker"');
    expect(content).toContain('[[kv_namespaces]]');
    expect(content).toContain('binding = "CACHE_KV"');
    expect(content).toContain('id = "abc123"');

    // Clean up
    rmSync(result!);
  });

  it('generates temp toml with D1 binding', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'd1_database', name: 'analytics', binding: 'ANALYTICS_DB', id: 'db-uuid-123' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[[d1_databases]]');
    expect(content).toContain('binding = "ANALYTICS_DB"');
    expect(content).toContain(
      `database_name = "${buildManagedD1DatabaseName('my-worker', 'analytics')}"`,
    );
    expect(content).toContain('database_id = "db-uuid-123"');

    rmSync(result!);
  });

  it('generates temp toml with Vectorize binding', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        {
          type: 'vectorize',
          name: 'embeddings',
          binding: 'VECTORIZE_EMBEDDINGS',
          id: 'flarebase-embeddings',
        },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[[vectorize]]');
    expect(content).toContain('binding = "VECTORIZE_EMBEDDINGS"');
    expect(content).toContain('index_name = "flarebase-embeddings"');

    rmSync(result!);
  });

  it('generates temp toml with mixed KV + D1 + Vectorize bindings', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'cache', binding: 'CACHE_KV', id: 'kv-id' },
        { type: 'd1_database', name: 'analytics', binding: 'ANALYTICS_DB', id: 'db-id' },
        { type: 'vectorize', name: 'embeddings', binding: 'VEC_EMB', id: 'flarebase-embeddings' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[[kv_namespaces]]');
    expect(content).toContain('[[d1_databases]]');
    expect(content).toContain('[[vectorize]]');
    // All three bindings present
    expect(content).toContain('binding = "CACHE_KV"');
    expect(content).toContain('binding = "ANALYTICS_DB"');
    expect(content).toContain('binding = "VEC_EMB"');

    rmSync(result!);
  });

  it('replaces existing KV bindings when the same binding is reprovisioned', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[[kv_namespaces]]',
        'binding = "CACHE_KV"',
        'id = "existing-id"',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'cache', binding: 'CACHE_KV', id: 'new-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('binding = "CACHE_KV"');
    expect(content).toContain('id = "new-id"');
    expect(content).not.toContain('id = "existing-id"');

    rmSync(result!);
  });

  it('replaces existing D1 bindings when the same binding is reprovisioned', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_name = "flarebase-auth"',
        'database_id = "local"',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'd1_database', name: 'auth', binding: 'DB', id: 'cloud-auth-id' },
        { type: 'd1_database', name: 'db-cache', binding: 'DB_D1_CACHE', id: 'cloud-cache-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('database_id = "cloud-auth-id"');
    expect(content).toContain('binding = "DB_D1_CACHE"');
    expect(content).not.toContain('database_id = "local"');

    rmSync(result!);
  });

  it('fails before writing a flat local config that references other or nonlocal databases', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    const options = {
      bindings: [{ type: 'd1_database' as const, name: 'primary', binding: 'DB', id: 'local' }],
      requirePrimaryD1: true,
    };
    for (const source of [
      'name = "flat"\n[[d1_databases]]\nbinding = "CONTROL_DB"\ndatabase_name = "old"\ndatabase_id = "local"\n',
      'name = "flat"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "remote"\ndatabase_id = "existing"\n',
      'name = "flat"\nd1_databases = [{ binding = "EXTRA", database_name = "extra", database_id = "local" }]\n',
      'name = "flat"\n[[hyperdrive]]\nbinding = "PG"\nid = "old"\n',
      'name = "flat"\n[["d1_databases"]]\nbinding = "EXTRA"\ndatabase_name = "extra"\ndatabase_id = "local"\n',
      'name = "flat"\n[env."staging"]\n"d1_databases" = [{ binding = "EXTRA", database_name = "extra", database_id = "local" }]\n',
      'name = "flat"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "local"\ndatabase_id = "local"\nremote = true\n',
      'name = "flat"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "local"\ndatabase_id = "local"\npreview_database_id = "different"\n',
    ]) {
      writeFileSync(wranglerPath, source);
      expect(() => generateTempWranglerToml(wranglerPath, options)).toThrow(/cannot reuse legacy or preconfigured/);
      expect(readFileSync(wranglerPath, 'utf-8')).toBe(source);
    }
  });

  it('preserves original wrangler.toml content', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    const original = [
      'name = "flarebase-worker"',
      'compatibility_date = "2024-01-01"',
      '',
      '[[kv_namespaces]]',
      'binding = "KV"',
      'id = "internal-kv-id"',
    ].join('\n');
    writeFileSync(wranglerPath, original);

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'cache', binding: 'USER_CACHE', id: 'user-cache-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    // Original content preserved at the top
    expect(content).toContain('name = "flarebase-worker"');
    expect(content).toContain('binding = "KV"');
    expect(content).toContain('id = "internal-kv-id"');
    // New binding appended
    expect(content).toContain('binding = "USER_CACHE"');
    expect(content).toContain('id = "user-cache-id"');
    // Auto-provisioned comment
    expect(content).toContain('Auto-provisioned bindings');

    rmSync(result!);
  });

  it('handles multiple KV bindings', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'cache', binding: 'CACHE_KV', id: 'cache-id' },
        { type: 'kv_namespace', name: 'sessions', binding: 'SESSIONS_KV', id: 'sessions-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    // Both KV namespaces present
    const kvCount = (content.match(/\[\[kv_namespaces\]\]/g) || []).length;
    expect(kvCount).toBe(2);
    expect(content).toContain('binding = "CACHE_KV"');
    expect(content).toContain('binding = "SESSIONS_KV"');

    rmSync(result!);
  });

  it('handles multiple D1 databases', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'd1_database', name: 'analytics', binding: 'ANALYTICS_DB', id: 'db1' },
        { type: 'd1_database', name: 'logs', binding: 'LOGS_DB', id: 'db2' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    const d1Count = (content.match(/\[\[d1_databases\]\]/g) || []).length;
    expect(d1Count).toBe(2);
    expect(content).toContain(
      `database_name = "${buildManagedD1DatabaseName('my-worker', 'analytics')}"`,
    );
    expect(content).toContain(
      `database_name = "${buildManagedD1DatabaseName('my-worker', 'logs')}"`,
    );

    rmSync(result!);
  });

  it('generates temp toml with rate-limit bindings only', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      rateLimitBindings: [
        { binding: 'DB_RATE_LIMITER', namespaceId: '2002', limit: 250, period: 60 },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[[unsafe.bindings]]');
    expect(content).toContain('name = "DB_RATE_LIMITER"');
    expect(content).toContain('namespace_id = "2002"');
    expect(content).toContain('simple = { limit = 250, period = 60 }');

    rmSync(result!);
  });

  it('replaces existing built-in rate-limit bindings with generated values', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[[unsafe.bindings]]',
        'name = "DB_RATE_LIMITER"',
        'type = "ratelimit"',
        'namespace_id = "1002"',
        'simple = { limit = 10000000, period = 60 }',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      rateLimitBindings: [
        { binding: 'DB_RATE_LIMITER', namespaceId: '9999', limit: 25, period: 10 },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('namespace_id = "9999"');
    expect(content).toContain('simple = { limit = 25, period = 10 }');
    expect(content).not.toContain('simple = { limit = 10000000, period = 60 }');

    rmSync(result!);
  });

  it('replaces existing triggers with the generated cron schedules', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[triggers]',
        'crons = ["0 * * * *"]',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      triggerMode: 'replace',
      managedCrons: ['*/5 * * * *'],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('crons = ["*/5 * * * *"]');
    expect(content).not.toContain('crons = ["0 * * * *"]');

    rmSync(result!);
  });

  it('preserves existing triggers by default when only bindings are appended', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[triggers]',
        'crons = ["0 * * * *"]',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'cache', binding: 'CACHE_KV', id: 'cache-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('crons = ["0 * * * *"]');
    expect(content).toContain('binding = "CACHE_KV"');

    rmSync(result!);
  });

  it('rewrites triggers only when explicitly replacing the managed cron set', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[triggers]',
        'crons = ["0 * * * *"]',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [],
      triggerMode: 'replace',
      managedCrons: [],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('[triggers]');
    expect(content).toContain('crons = []');
    expect(content).not.toContain('crons = ["0 * * * *"]');

    rmSync(result!);
  });

  it('dedupes duplicate KV bindings by binding name', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'kv_namespace', name: 'lab', binding: 'KV', id: 'kv-id' },
        { type: 'kv_namespace', name: 'test', binding: 'KV', id: 'kv-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect((content.match(/\[\[kv_namespaces\]\]/g) || []).length).toBe(1);

    rmSync(result!);
  });

  it('dedupes duplicate D1 bindings by binding name', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "my-worker"\n');

    const result = generateTempWranglerToml(wranglerPath, {
      bindings: [
        { type: 'd1_database', name: 'analytics', binding: 'DB_D1_SHARED', id: 'db-id' },
        { type: 'd1_database', name: 'test', binding: 'DB_D1_SHARED', id: 'db-id' },
      ],
    });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect((content.match(/\[\[d1_databases\]\]/g) || []).length).toBe(1);

    rmSync(result!);
  });

  it('normalizes legacy assets blocks that use Windows-style separators', () => {
    const wranglerPath = join(tmpDir, 'wrangler.toml');
    writeFileSync(
      wranglerPath,
      [
        'name = "my-worker"',
        '',
        '[assets]',
        'directory = ".flarebase\\\\runtime\\\\server\\\\admin-build"',
        'binding = "ASSETS"',
      ].join('\n'),
    );

    const result = generateTempWranglerToml(wranglerPath, { bindings: [] });

    expect(result).not.toBeNull();
    const content = readFileSync(result!, 'utf-8');
    expect(content).toContain('directory = ".flarebase/runtime/server/app-assets"');
    expect(content).toContain('run_worker_first = true');

    rmSync(result!);
  });
});

describe('hosted managed schedule authority', () => {
  it('reads deploy cron triggers from the built app manifest', () => {
    const source = readFileSync(new URL('../src/commands/deploy.ts', import.meta.url), 'utf-8');
    expect(source).toContain('deployBundle.manifest.schedules.crons');
    expect(source).toContain('const functions = deployBundle.functions');
    expect(source).not.toContain('function collectManagedCronSchedules');
    expect(source).not.toContain('collectManagedCronSchedules(configJson)');
    expect(source).not.toContain('functions = scanFunctions(functionsDir)');
  });
});

describe('dedupeManifestResources', () => {
  it('keeps only the latest logical resource for the same binding', () => {
    const resources = dedupeManifestResources([
      { type: 'd1_database', name: 'db-shared', binding: 'DB_D1_SHARED', id: 'stale-id' },
      { type: 'd1_database', name: 'db-shared', binding: 'DB_D1_SHARED', id: 'fresh-id' },
    ]);

    expect(resources).toEqual([
      { type: 'd1_database', name: 'db-shared', binding: 'DB_D1_SHARED', id: 'fresh-id' },
    ]);
  });
});

describe('parseWranglerJsonOutput', () => {
  it('parses pure JSON output', () => {
    expect(parseWranglerJsonOutput('[{"name":"flarebase-embeddings"}]')).toEqual([
      { name: 'flarebase-embeddings' },
    ]);
  });

  it('parses JSON output with Wrangler banner lines before the payload', () => {
    const output = [
      '📋 Listing Vectorize indexes...',
      '[{"name":"flarebase-embeddings","config":{"dimensions":1536}}]',
    ].join('\n');

    expect(parseWranglerJsonOutput(output)).toEqual([
      { name: 'flarebase-embeddings', config: { dimensions: 1536 } },
    ]);
  });
});

describe('resolveRateLimitBindings', () => {
  it('returns built-in defaults when config is absent', () => {
    const bindings = resolveRateLimitBindings();
    expect(bindings).toHaveLength(8);
    expect(bindings.find((binding) => binding.group === 'db')).toMatchObject({
      binding: 'DB_RATE_LIMITER',
      namespaceId: '1002',
      limit: 10000000,
      period: 60,
    });
  });

  it('applies binding overrides from config', () => {
    const bindings = resolveRateLimitBindings({
      rateLimiting: {
        db: {
          requests: 100,
          window: '60s',
          binding: {
            limit: 250,
            period: 10,
            namespaceId: '4242',
          },
        },
      },
    });

    expect(bindings.find((binding) => binding.group === 'db')).toMatchObject({
      namespaceId: '4242',
      limit: 250,
      period: 10,
    });
  });

  it('omits bindings that are explicitly disabled', () => {
    const bindings = resolveRateLimitBindings({
      rateLimiting: {
        authSignin: {
          requests: 10,
          window: '60s',
          binding: {
            enabled: false,
          },
        },
      },
    });

    expect(bindings.find((binding) => binding.group === 'authSignin')).toBeUndefined();
    expect(bindings.find((binding) => binding.group === 'db')).toBeDefined();
  });
});
