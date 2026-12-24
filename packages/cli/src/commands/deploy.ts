import { readPublishedWorkerMigrationTag, readPublishedWorkerMigrationTagOptional } from '../lib/cloudflare/deploy.js';
import { hasStagedManagedDoMigrations, loadTableStorageMigrationOrder, persistTableStorageMigrationOrder, verifyStagedMigrationBase } from '../lib/table-storage-migrations.js';
import { Command } from 'commander';
import { resolveDatabaseTables, type FlareBaseConfig } from '@flarebase/shared';
import { finalizePrimaryD1Ownership, resolveCompletedPrimaryD1 } from '../lib/primary-d1-ownership.js';
import { finalizeKvOwnership, planKvBindings } from '../lib/cloudflare-kv-ownership.js';
import { finalizeVectorizeOwnership, planVectorizeBindings, provisionVectorizeOwnership } from '../lib/cloudflare-vectorize-ownership.js';
import { finalizeR2Ownership, provisionR2Ownership } from '../lib/cloudflare-r2-ownership.js';
import {
  ensureWorkerOwnership, finalizeWorkerOwnership, requireWorkerOwnership, toWorkerOwnership,
} from '../lib/cloudflare-worker-ownership.js';
import { finalizeTurnstileOwnership, openTurnstileOwnership, ownedTurnstileFromManifest, turnstileManifestRecord } from '../lib/cloudflare-turnstile-ownership.js';
import {
  parseD1DatabaseListOutput, parseKvNamespaceListOutput, parseWranglerJsonOutput,
  registerDeploySubprocessTimeout, type DeployLease,
} from '../lib/cloudflare/deploy.js';
import { bindCloudflareDeploy } from '../lib/bind-cloudflare-deploy.js';
import { wranglerHint } from '../lib/wrangler.js';
import {
  existsSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { createHash } from 'node:crypto';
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
import { isCliStructuredError, raiseCliError } from '../lib/agent-contract.js';
import { ensureCloudflareAuth, ensureWranglerToml, resolveApiToken } from '../lib/cf-auth.js';
import { spin } from '../lib/spinner.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import {
  finalizeTurnstileProvision,
  injectCaptchaSiteKey,
  provisionTurnstile,
  type TurnstileProvisionResult,
} from '../lib/turnstile-provision.js';
import {
  assertCloudflareAccountContinuity,
  readCloudflareDeployManifest,
  writeCloudflareDeployManifest,
  type CloudflareResourceRecord,
  type CloudflareDeployManifest,
} from '../lib/cloudflare-deploy-manifest.js';
import {
  buildManagedWorkerResourceName,
} from '../lib/managed-resource-names.js';
import {
  resolveDeclaredPrimaryD1DatabaseName,
  resolveProjectWranglerPath,
} from '../lib/project-runtime.js';
import { syncAppBundle } from '../lib/app-bundle.js';
import {
  ANSI_ESCAPE_REGEX,
  assertReleasePostDeployWorkerUrl,
  extractWorkerUrlFromWranglerDeployOutput,
  extractWorkerVersionIdFromWranglerDeployOutput,
  parseBootstrapAdminOrigin,
  resolveAdminUrlFromRuntime,
  resolveCloudflareEmailBinding,
  resolveDeployAdminEnabled,
  resolveDeployedWorkerUrl,
  resolveWorkerNameFromProject,
  runProjectPostScaffoldHook,
  validateConfig,
  verifyBootstrapAdminDomain,
} from '../lib/deploy-config-validation.js';
import {
  assertLeanCoreWranglerStorage,
  assertRequiredBindingCoverage,
  assertWorkerIdentityContinuity,
  dedupeBindingConfigs,
  dedupeManifestResources,
  provisionKvNamespaces,
  provisionPrimaryD1,
} from '../lib/deploy-provisioning.js';
import {
  assertNoActiveHostedDeployProcessOverrides,
  assertNoDeployOnlyReleaseSecretVars,
  assertNoDeployOnlyRemoteWorkerSecrets,
  assertNoReservedReleaseSecretVars,
  assertNoReservedRemoteWorkerSecrets,
  collectAuthEnvWarnings,
  prepareAtomicDeploySecrets,
  registerDeploySecretCleanup,
  resolveReleaseSecretVars,
  scavengeStaleDeploySecrets,
} from '../lib/deploy-secrets.js';

export {
  extractWorkerUrlFromWranglerDeployOutput,
  extractWorkerVersionIdFromWranglerDeployOutput,
  registerDeploySecretCleanup,
  resolveAdminUrlFromRuntime,
  resolveDeployAdminEnabled,
  runProjectPostScaffoldHook,
  scavengeStaleDeploySecrets,
  validateConfig,
  verifyBootstrapAdminDomain,
};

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

export const deployCommand = new Command('deploy')
  .alias('dp')
  .description('Deploy to Cloudflare')
  .option('--env-file <path>', 'Read application variables and secrets from this explicit file')
  .option('--dry-run', 'Validate config without deploying')
  .option('--disable-admin', 'Disable the Admin Dashboard (/admin and /admin/api/*) for this deployment')
  .option('--enable-admin', 'Explicitly enable the Admin Dashboard, overriding config or environment defaults')
  .option('--bootstrap-admin-url <https-origin>', 'Verified Cloudflare Custom Domain for post-deploy checks')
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
    bootstrapAdminUrl?: string;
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
      const storedWorkerName = resolveWorkerNameFromProject(projectDir);
      ownedTurnstileFromManifest(storedPreviousManifest, storedWorker);
      resolveCompletedPrimaryD1(storedPreviousManifest, {
        accountId: storedPreviousManifest.accountId,
        workerName: storedWorkerName,
        databaseName: resolveDeclaredPrimaryD1DatabaseName(projectDir, storedWorkerName),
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
        hint: 'Read node_modules/@eslizn/flarebase/README.md for configuration, access rules, and hooks.',
        details: {
          errors,
        },
      });
    }

    let cloudflareEmailBinding = resolveCloudflareEmailBinding(configJson);
    let selfDestructCfg = configJson?.selfDestruct as { enabled?: boolean } | undefined;
    let storeCfCredentials = selfDestructCfg?.enabled === true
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
    const computeConfigFingerprint = (): string => {
      const hash = createHash('sha256');
      if (existsSync(configPath)) {
        hash.update('config:');
        hash.update(readFileSync(configPath));
      }
      const configDir = join(projectDir, 'config');
      if (existsSync(configDir)) {
        const walk = (dir: string) => {
          for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const fullPath = join(dir, entry.name);
            if (entry.isDirectory()) walk(fullPath);
            else if (entry.isFile() && /\.(ts|js|mts|cts|mjs|cjs)$/.test(entry.name)) {
              hash.update(fullPath);
              hash.update(readFileSync(fullPath));
            }
          }
        };
        walk(configDir);
      }
      return hash.digest('hex');
    };
    const configHashBeforeHook = computeConfigFingerprint();
    runProjectPostScaffoldHook(projectDir);
    if (existsSync(configPath) && computeConfigFingerprint() !== configHashBeforeHook) {
      const reloadWarnings: string[] = [];
      const reloadErrors: string[] = [];
      try {
        configJson = loadConfigSafe(configPath, projectDir, { env: configEvaluationEnv });
        if (configJson) {
          validateConfig(configJson, reloadWarnings, reloadErrors);
          try {
            planKvBindings(configJson.kv as Record<string, { binding: string }> | undefined, sourceBindings?.kv);
          } catch (error) {
            reloadErrors.push(error instanceof Error ? error.message : 'Invalid KV bindings.');
          }
          try {
            planVectorizeBindings(configJson.vectorize as Parameters<typeof planVectorizeBindings>[0], sourceBindings?.vectorize);
          } catch (error) {
            reloadErrors.push(error instanceof Error ? error.message : 'Invalid Vectorize bindings.');
          }
        }
      } catch (err) {
        raiseCliError({
          code: 'deploy_config_evaluation_failed',
          message: `Failed to reload flarebase.config.ts after post-scaffold hook: ${(err as Error).message}`,
          hint: 'Fix the config changes made by the post-scaffold hook before deploying.',
        });
      }
      if (reloadErrors.length > 0) {
        raiseCliError({
          code: 'deploy_config_invalid',
          message: `${reloadErrors.length} config error(s) found after post-scaffold hook. Fix them before deploying.`,
          details: { errors: reloadErrors },
        });
      }
      adminResolution = resolveDeployAdminEnabled(options, process.env, releaseVars, configJson);
      cloudflareEmailBinding = resolveCloudflareEmailBinding(configJson);
      selfDestructCfg = configJson?.selfDestruct as { enabled?: boolean } | undefined;
      storeCfCredentials = selfDestructCfg?.enabled === true
        || process.env.FLAREBASE_STORE_CF_TOKEN === '1';
      if (configJson) {
        try {
          currentSnapshot = buildSnapshot(resolveDatabaseTables(configJson as FlareBaseConfig));
          const savedSnapshot = loadSnapshot(projectDir);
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
            message: `Schema change detection failed after post-scaffold hook: ${err instanceof Error ? err.message : String(err)}`,
            hint: 'Restore the last valid primary DB schema lock or review post-scaffold hook changes.',
          });
        }
      }
    }
    const deployBundle = createDeployAppBundle(
      projectDir,
      join('.flarebase', 'targets', 'deploy-app'),
      configEvaluationEnv,
      tableStorageMigrationOrder?.tags,
      adminResolution.enabled,
    );
    const functions = deployBundle.functions;
    if (existsSync(functionsDir) && functions.length === 0 && !isQuiet()) {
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
    const primaryTarget = {
      accountId: cfAuth.accountId,
      workerName: currentWorkerName,
      databaseName: resolveDeclaredPrimaryD1DatabaseName(projectDir, currentWorkerName),
    };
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
    if (!isQuiet()) {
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
    }

    // ─── Cron Schedule Extraction ───
    // Use the cron inventory from the same config and functions staged for this Worker.
    const cronSchedules = [...deployBundle.schedules.crons];

    // ─── Cloudflare Resource Provisioning ───
    const provisionedBindings: ProvisionedBinding[] = [];
    let ownedKv: ReturnType<typeof provisionKvNamespaces>;
    let ownedVectorize: Awaited<ReturnType<typeof provisionVectorizeOwnership>>;
    let ownedR2: Awaited<ReturnType<typeof provisionR2Ownership>>;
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
      if (!isQuiet()) {
        console.log(chalk.green('✓'), `Generated temp wrangler.toml with ${provisionedBindings.length} resource binding(s)`);
      }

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
          if (tempWranglerPath && existsSync(tempWranglerPath)) {
            try { unlinkSync(tempWranglerPath); } catch { /* ignore cleanup errors */ }
          }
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
        if (!isQuiet()) console.log();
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
      disposeTempDeploySecretCleanup?.();
      disposeTempDeploySecretCleanup = null;
      if (tempWranglerPath && existsSync(tempWranglerPath)) {
        try { unlinkSync(tempWranglerPath); } catch { /* ignore cleanup errors */ }
      }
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
    if (tempWranglerPath && !isQuiet()) {
      console.log(chalk.dim(`  Using generated config: ${tempWranglerPath}`));
    }
    if (tempDeploySecretsPath && !isQuiet()) {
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
        stdout: text => {
          if (!isQuiet()) process.stdout.write(text);
        },
        stderr: text => { process.stderr.write(text); },
      }));
      if (tempWranglerPath) {
        try {
          unlinkSync(tempWranglerPath);
        } catch {
          // The staged config may already have been removed.
        }
        if (!isQuiet()) console.log(chalk.dim('  Cleaned up temp wrangler.toml'));
      }
      if (tempDeploySecretsPath) {
        disposeTempDeploySecretCleanup?.();
        if (!isQuiet()) console.log(chalk.dim('  Removed temporary deploy secrets file'));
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

    // A custom domain is verified against the authenticated account for this
    // request. The manifest retains its separate workers.dev identity authority.
    const postDeployUrl = bootstrapAdminOrigin
      ? await verifyBootstrapAdminDomain(bootstrapAdminOrigin, cfAuth.accountId, currentWorkerName, resolveApiToken().token)
      : deployedWorkerUrl;
    if (adminResolution.enabled) {
      assertReleasePostDeployWorkerUrl(configJson, postDeployUrl);
    }

    const deployedAdminUrl = adminResolution.enabled && postDeployUrl
      ? await resolveAdminUrlFromRuntime(postDeployUrl)
      : null;

    // Save schema snapshot on successful deploy before emitting final JSON line
    if (currentSnapshot) {
      try {
        saveSnapshot(projectDir, currentSnapshot);
        if (!isQuiet()) {
          console.log(chalk.dim('  Schema snapshot updated (flarebase-schema.lock.json)'));
        }
      } catch (err) {
        console.warn(
          chalk.yellow('⚠ Failed to save schema snapshot:'),
          err instanceof Error ? err.message : err,
        );
        console.warn(chalk.yellow('  Next deploy may not detect destructive changes correctly.'));
      }
    }

    // ─── Post-deploy: Success ───
    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        url: postDeployUrl,
        admin: { enabled: adminResolution.enabled },
        adminUrl: deployedAdminUrl,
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
    }
  });
