import { Command, CommanderError } from 'commander';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  unlinkSync,
  watch,
} from 'node:fs';
import { basename, dirname, relative, resolve, join } from 'node:path';
import chalk from 'chalk';
import { resolveDatabaseTables, type PluginInstance } from '@flarebase/shared';
import { readExplicitEnvFile } from '../lib/env-file.js';
import { prepareWranglerDevTool } from '../lib/runtime-scaffold.js';
import { resolveLocalDevBindings } from '../lib/project-runtime.js';
import { acquirePrimaryD1StateLease, claimPrimaryD1State, planLocalTableStorage, resetPrimaryD1State } from '../lib/local-d1-state.js';
import { generateTempWranglerToml } from '../lib/deploy-shared.js';
import { isCliStructuredError, raiseCliError } from '../lib/agent-contract.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import { syncAppBundle, syncAppBundleFunctions } from '../lib/app-bundle.js';
import {
  DEFAULT_DEV_PORT,
  DEFAULT_WRANGLER_INSPECTOR_PORT,
  closeHttpServer,
  findAndReservePort,
  findAvailablePort,
  getPortReservationPath,
  isPortAvailable,
  openBrowser,
  parsePort,
  reserveDevPorts,
  resolveDevPersistence,
  resolveDevPorts,
  sanitizeIsolationName,
  terminateChildProcessTree,
  waitForServer,
  type DevIsolationOption,
  type DevPersistence,
  type ReservedDevPorts,
} from '../lib/dev-ports.js';
import {
  DEV_REQUIRED_COMPATIBILITY_FLAGS,
  appendRecentOutputChunk,
  assertNoLocalDevBuildMarker,
  collectDevRuntimeConfigEnv,
  ensureDevJwtSecrets,
  evaluateDevConfig,
  filterWranglerStderrChunkForDisplay,
  flushRecentOutputRemainder,
  flushWranglerStderrDisplayRemainder,
  getPathSignature,
  inferWranglerDevExitHint,
  listConfigWatchFiles,
  missingDevJwtSecrets,
  rebuildFunctionsRegistry,
  resolveDevRateLimitBindings,
  resolveWorkerCompileDefinitions,
  resolveWorkerVarBindings,
  resolveWranglerDevProcessEnv,
  serializeDevBundleVars,
  shouldSuppressWranglerStderrLine,
  writeDevBundleVars,
} from '../lib/dev-runtime-env.js';

export {
  ensureDevJwtSecrets,
  findAndReservePort,
  findAvailablePort,
  isPortAvailable,
  reserveDevPorts,
  resolveDevPersistence,
  resolveDevPorts,
  resolveLocalDevBindings,
};

/**
 * `npm run flarebase -- dev` — Local development server using Miniflare.
 *
 * Wraps `wrangler dev` with:
 * 1. Plugin detection
 * 2. functions/ watch → _functions-registry.ts 자동 재생성
 * 3. flarebase.config.ts watch → runtime config refresh + wrangler 재시작
 */
export const devCommand = new Command('dev')
  .alias('dv')
  .description('Start local development server')
  .option('-p, --port <port>', 'Preferred port number', String(DEFAULT_DEV_PORT))
  .option('--auto-port', 'When the preferred --port is busy, use the next available port')
  .option('--host <host>', 'Bind wrangler dev to a specific host or IP address')
  .option('--inspector-port <port>', 'Bind wrangler dev inspector to a specific port')
  .option('--isolated [name]', 'Use an isolated local state directory (defaults to the selected port)')
  .option('--reset-local-db', 'Archive the selected local D1 store and exit without starting dev')
  .option('--open', 'Open admin dashboard in browser')
  .option('--no-frontend', 'Serve only the API and admin; use a separate business frontend dev server')
  .option('--env-file <path>', 'Read runtime variables from this explicit file')
  .action(async (options: {
    port: string;
    autoPort?: boolean;
    host?: string;
    inspectorPort?: string;
    open: boolean;
    frontend?: boolean;
    isolated?: DevIsolationOption;
    resetLocalDb?: boolean;
    envFile?: string;
  }, command: Command) => {
    const projectDir = resolve('.');
    const configPath = join(projectDir, 'flarebase.config.ts');
    const configDir = join(projectDir, 'config');
    const envFile = options.envFile === undefined ? undefined : resolve(options.envFile);
    const readRuntimeEnv = () => collectDevRuntimeConfigEnv(readExplicitEnvFile(envFile), process.env, !!envFile);
    const readReadyRuntimeEnv = () => {
      const values = readRuntimeEnv();
      const missing = missingDevJwtSecrets(values);
      if (missing.length > 0) throw new Error(`Missing runtime values: ${missing.join(', ')}.`);
      return values;
    };
    const devBundleOutput = join('.flarebase', 'targets', 'dev-app-primary');
    let devBundleDir = resolve(projectDir, devBundleOutput);

    if (!existsSync(configPath)) {
      raiseCliError({
        code: 'dev_config_not_found',
        message: 'flarebase.config.ts not found.',
        hint: 'Install FlareBase from Git and run `npm run flarebase -- init --no-dev`.',
      });
    }

    let generatedDevSecrets: string[] = [];
    try {
      // Refuse a retired layout before touching local secrets, state, or a dev bundle.
      evaluateDevConfig(configPath, projectDir, readRuntimeEnv());
      if (!options.resetLocalDb) generatedDevSecrets = ensureDevJwtSecrets(envFile);
    } catch (error) {
      raiseCliError({
        code: 'dev_runtime_config_failed',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Check flarebase.config.ts and the selected runtime variable source before starting dev.',
      });
    }

    const preferredPort = parsePort(options.port, '--port');
    const preferredInspectorPort = options.inspectorPort
      ? parsePort(options.inspectorPort, '--inspector-port')
      : undefined;
    const explicitPortRequested = command.getOptionValueSource('port') === 'cli';
    if (options.resetLocalDb && options.autoPort) {
      raiseCliError({
        code: 'dev_reset_target_ambiguous',
        message: '--reset-local-db cannot be combined with --auto-port.',
        hint: 'Use the exact --port and --isolated name associated with the local database.',
      });
    }
    const strictPort = options.resetLocalDb || (explicitPortRequested && !options.autoPort);
    let resolvedPorts: ReservedDevPorts;
    try {
      resolvedPorts = await reserveDevPorts(preferredPort, preferredInspectorPort, {
        strictPort,
      });
    } catch (error) {
      raiseCliError({
        code: 'dev_port_unavailable',
        message: (error as Error).message,
        hint: strictPort
          ? 'Choose a different --port or rerun with --auto-port to allow fallback.'
          : 'Choose a different port, free the port, or retry once the other dev server stops.',
      });
    }
    if (options.resetLocalDb) {
      try {
        const persistence = resolveDevPersistence(projectDir, resolvedPorts.port, options.isolated);
        const recoveryPath = resetPrimaryD1State(projectDir, persistence.persistTo);
        if (isJson()) {
          console.log(JSON.stringify({
            status: 'success', reset: !!recoveryPath, stateDir: persistence.persistTo,
            recoveryPath: recoveryPath ?? null,
          }));
        } else if (!isQuiet()) {
          console.log(recoveryPath
            ? `Archived local D1 data at ${recoveryPath}. Start dev to initialize fresh data.`
            : 'The selected local state has no D1 data to reset.');
        }
      } catch (error) {
        raiseCliError({
          code: 'dev_reset_local_db_failed',
          message: error instanceof Error ? error.message : String(error),
          hint: 'Stop dev and select a verified local project state before retrying.',
        });
      } finally {
        await resolvedPorts.release();
      }
      return;
    }

    let persistence: DevPersistence;
    let releasePrimaryState: () => void;
    try {
      persistence = resolveDevPersistence(projectDir, resolvedPorts.port, options.isolated);
      claimPrimaryD1State(projectDir, persistence.persistTo);
      releasePrimaryState = acquirePrimaryD1StateLease(projectDir, persistence.persistTo);
    } catch (error) {
      await resolvedPorts.release();
      raiseCliError({
        code: 'dev_runtime_config_failed',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Choose a fresh --isolated directory or restore the project-owned state.',
      });
    }
    const localApiUrl = `http://localhost:${resolvedPorts.port}`;
    const localAdminUrl = `${localApiUrl}/admin`;

    console.log(chalk.blue('⚡ Starting FlareBase dev server...'));
    if (resolvedPorts.portChanged) {
      console.log(chalk.yellow('↪'), `Port ${preferredPort} is in use — using ${resolvedPorts.port} instead`);
    } else {
      console.log(chalk.dim(`  Port: ${resolvedPorts.port}`));
    }
    console.log(chalk.dim(`  API: ${localApiUrl}`));
    console.log(chalk.dim(`  Admin: ${localAdminUrl}`));
    if (resolvedPorts.sidecarChanged) {
      console.log(
        chalk.yellow('↪'),
        `Sidecar port ${resolvedPorts.port + 1} is in use — using ${resolvedPorts.sidecarPort} instead`,
      );
    }
    if (!options.inspectorPort) {
      if (resolvedPorts.inspectorChanged) {
        console.log(
          chalk.yellow('↪'),
          `Inspector port ${DEFAULT_WRANGLER_INSPECTOR_PORT} is in use — using ${resolvedPorts.inspectorPort} instead`,
        );
      } else {
        console.log(chalk.dim(`  Inspector: ${resolvedPorts.inspectorPort}`));
      }
    }
    if (generatedDevSecrets.length > 0 && envFile) {
      const label = generatedDevSecrets.length === 1 ? 'secret' : 'secrets';
      console.log(
        chalk.green('✓'),
        `Generated missing local JWT ${label} in ${(relative(projectDir, envFile) || envFile)}`,
      );
    }

    let preparedBundleConfig: Record<string, unknown> | null = null;
    let isBundleSyncing = false;

    // Display release mode
    try {
      const envValues = readReadyRuntimeEnv();
      const config = evaluateDevConfig(configPath, projectDir, envValues);
      console.log(chalk.dim(`  State: ${persistence.persistTo}`));
      claimPrimaryD1State(projectDir, persistence.persistTo);
      const recordTableStorage = planLocalTableStorage(projectDir, persistence.persistTo, resolveDatabaseTables(config));
      const initialBundle = syncAppBundle(projectDir, devBundleOutput, {
        configEvaluationEnv: envValues,
        includeFrontendAssets: options.frontend,
      });
      recordTableStorage();
      writeDevBundleVars(initialBundle.outputDir, envValues);
      devBundleDir = initialBundle.outputDir;
      preparedBundleConfig = config;
      if (config.release) {
        console.log(
          chalk.yellow('🔒'),
          'Release mode (release: true) — local dev enforces explicit access rules.',
        );
        console.log(
          chalk.dim(
            '  Add public.* and access.* rules to match production behavior and avoid unexpected access-denied errors.',
          ),
        );
      } else {
        console.log(
          chalk.green('🔓'),
          'Development mode (release: false) — missing access rules fall back to allow-by-default locally.',
        );
        console.log(
          chalk.dim(
            '  This is dev-only behavior. Add explicit public.* and access.* rules to preview production behavior and silence fallback warnings.',
          ),
        );
      }
      console.log(chalk.dim(`  Bundle: ${relative(projectDir, devBundleDir) || devBundleDir}`));

    } catch (err) {
      const message = (err as Error).message ?? String(err);
      console.error(chalk.red('✗'), 'Failed to parse flarebase.config.ts:');
      // Show detailed error info (file location, syntax details) when available
      for (const line of message.split('\n').slice(0, 8)) {
        if (line.trim()) console.error(chalk.dim(`  ${line.trim()}`));
      }
    }

    console.log();

    const functionsDir = join(projectDir, 'functions');
    const syncDevBundle = (): boolean => {
      if (isBundleSyncing) return false;
      isBundleSyncing = true;
      try {
        const envValues = readReadyRuntimeEnv();
        const config = evaluateDevConfig(configPath, projectDir, envValues);
        claimPrimaryD1State(projectDir, persistence.persistTo);
        const recordTableStorage = planLocalTableStorage(projectDir, persistence.persistTo, resolveDatabaseTables(config));
        const result = syncAppBundle(projectDir, devBundleDir, {
          configEvaluationEnv: envValues,
          includeFrontendAssets: options.frontend,
        });
        recordTableStorage();
        writeDevBundleVars(result.outputDir, envValues);
        devBundleDir = result.outputDir;
        preparedBundleConfig = config;
        return true;
      } catch (err) {
        console.error(
          chalk.red('✗'),
          'App bundle refresh failed:',
          (err as Error).message?.split('\n')[0] ?? 'Unknown app bundle error.',
        );
        console.log(chalk.dim(`  → Check ${configPath} and the frontend/functions inputs, then save again.`));
        return false;
      } finally {
        isBundleSyncing = false;
      }
    };
    const syncDevFunctions = (): boolean => {
      if (isBundleSyncing) return false;
      isBundleSyncing = true;
      try {
        const config = evaluateDevConfig(configPath, projectDir, readReadyRuntimeEnv());
        syncAppBundleFunctions(projectDir, devBundleDir, config.plugins as PluginInstance[] | undefined);
        return true;
      } catch (err) {
        console.error(
          chalk.red('✗'),
          'Function bundle refresh failed:',
          (err as Error).message?.split('\n')[0] ?? 'Unknown function bundle error.',
        );
        console.log(chalk.dim(`  → Check ${functionsDir}, then save again.`));
        return false;
      } finally {
        isBundleSyncing = false;
      }
    };
    let functionsDebounce: ReturnType<typeof setTimeout> | null = null;
    let configDebounce: ReturnType<typeof setTimeout> | null = null;
    let configPathDebounce: ReturnType<typeof setTimeout> | null = null;
    const configDirDebounces = new Map<string, ReturnType<typeof setTimeout>>();
    let envPathDebounce: ReturnType<typeof setTimeout> | null = null;
    let extensionsDebounce: ReturnType<typeof setTimeout> | null = null;
    let respawnTimer: ReturnType<typeof setTimeout> | null = null;
    let wranglerProcess: ChildProcess | null = null;
    let lastConfigSignature = getPathSignature(configPath);
    const configFileSignatures = new Map<string, string | null>();
    const cleanupHandles: Array<{ close: () => void }> = [];
    let tempWranglerPath: string | null = null;
    let sidecarServer: ReturnType<typeof import('node:http').createServer> | null = null;
    let keepRunning = true;
    let restartRequested = false;
    let interruptionSignal: NodeJS.Signals | null = null;
    let sessionSettled = false;

    // ─── Watch: functions/ → 자동 재생성 ───
    if (existsSync(functionsDir)) {
      try {
        const watcher = watch(functionsDir, { recursive: true }, (_eventType, filename) => {
          if (!filename || !filename.endsWith('.ts')) return;
          if (filename.split(/[\\/]/).some((part) => part.startsWith('.')) || filename.endsWith('.tmp')) return;

          // Debounce: 파일 저장 시 여러 이벤트 발생 → 300ms 후 1번만 실행
          if (functionsDebounce) clearTimeout(functionsDebounce);
          functionsDebounce = setTimeout(() => {
            functionsDebounce = null;
            if (!keepRunning || sessionSettled) return;
            console.log();
            console.log(chalk.blue('🔄'), `functions/${filename} changed — refreshing app bundle...`);
            if (syncDevFunctions()) {
              console.log(chalk.green('✓'), 'Dev app bundle refreshed');
            }
          }, 300);
        });
        cleanupHandles.push(watcher);
        console.log(chalk.dim('  👀 Watching functions/ for changes'));
      } catch {
        // watch may not support recursive on all platforms
      }
    }

    // ─── Watch: flarebase.config.ts → runtime reload ───
    function cleanupTempWrangler(): void {
      if (!tempWranglerPath) return;
      try {
        unlinkSync(tempWranglerPath);
      } catch {
        /* cleanup non-fatal */
      }
      tempWranglerPath = null;
    }

    async function releaseSessionResources(): Promise<void> {
      if (functionsDebounce) {
        clearTimeout(functionsDebounce);
        functionsDebounce = null;
      }
      if (configDebounce) {
        clearTimeout(configDebounce);
        configDebounce = null;
      }
      if (configPathDebounce) {
        clearTimeout(configPathDebounce);
        configPathDebounce = null;
      }
      for (const timer of configDirDebounces.values()) {
        clearTimeout(timer);
      }
      configDirDebounces.clear();
      if (envPathDebounce) {
        clearTimeout(envPathDebounce);
        envPathDebounce = null;
      }
      if (extensionsDebounce) {
        clearTimeout(extensionsDebounce);
        extensionsDebounce = null;
      }
      if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = null;
      }
      const activeWrangler = wranglerProcess;
      wranglerProcess = null;
      if (activeWrangler) {
        await terminateChildProcessTree(activeWrangler, keepRunning ? 'SIGTERM' : 'SIGKILL');
      }
      cleanupTempWrangler();
      for (const handle of cleanupHandles.splice(0)) {
        try {
          handle.close();
        } catch {
          /* ignore watcher close errors */
        }
      }
      const activeSidecar = sidecarServer;
      sidecarServer = null;
      await closeHttpServer(activeSidecar);
      releasePrimaryState();
      await resolvedPorts.release();
    }

    let resolveSession!: () => void;
    let rejectSession!: (error: unknown) => void;
    const sessionDone = new Promise<void>((resolve, reject) => {
      resolveSession = resolve;
      rejectSession = reject;
    });

    async function settleSession(error?: unknown): Promise<void> {
      if (sessionSettled) return;
      sessionSettled = true;
      await releaseSessionResources();
      if (error) {
        rejectSession(error);
      } else {
        resolveSession();
      }
    }

    const onConfigChange = (label: string) => {
      if (!keepRunning || sessionSettled) return;
      if (functionsDebounce) {
        clearTimeout(functionsDebounce);
        functionsDebounce = null;
      }
      if (configDebounce) clearTimeout(configDebounce);
      configDebounce = setTimeout(() => {
        configDebounce = null;
        if (!keepRunning || sessionSettled) return;
        console.log();
        console.log(chalk.blue('🔄'), `${label} changed — reloading config...`);
        if (!syncDevBundle()) {
          return;
        }
        if (wranglerProcess) {
          console.log(chalk.yellow('♻️'), 'Restarting wrangler dev...');
          restartRequested = true;
          void terminateChildProcessTree(wranglerProcess, 'SIGTERM');
        }
      }, 500);
    };

    try {
      // Editors atomically replace the config inode; watch the parent so
      // later edits continue to be observed after the first replacement.
      const watcher = watch(dirname(configPath), (_eventType, filename) => {
        if (filename && filename !== basename(configPath)) return;
        if (configPathDebounce) clearTimeout(configPathDebounce);
        configPathDebounce = setTimeout(() => {
          configPathDebounce = null;
          if (!keepRunning || sessionSettled) return;
          const nextSignature = getPathSignature(configPath);
          if (!nextSignature || nextSignature === lastConfigSignature) return;
          lastConfigSignature = nextSignature;
          onConfigChange('flarebase.config.ts');
        }, 150);
      });
      cleanupHandles.push(watcher);
      console.log(chalk.dim('  👀 Watching flarebase.config.ts for changes'));
    } catch {
      // file watch error — non-fatal
    }

    if (existsSync(configDir)) {
      for (const filePath of listConfigWatchFiles(configDir)) {
        configFileSignatures.set(filePath, getPathSignature(filePath));
      }
      try {
        const watcher = watch(configDir, { recursive: true }, (_eventType, filename) => {
          if (!filename || !/\.(ts|js|mts|cts|mjs|cjs)$/.test(filename)) return;
          const changedPath = join(configDir, filename);
          const existingDebounce = configDirDebounces.get(changedPath);
          if (existingDebounce) clearTimeout(existingDebounce);
          configDirDebounces.set(
            changedPath,
            setTimeout(() => {
              configDirDebounces.delete(changedPath);
              if (!keepRunning || sessionSettled) return;
              const nextSignature = getPathSignature(changedPath);
              const previousSignature = configFileSignatures.get(changedPath) ?? null;
              if (nextSignature === previousSignature) return;
              if (!nextSignature && previousSignature === null) return;
              configFileSignatures.set(changedPath, nextSignature);
              onConfigChange(`config/${filename}`);
            }, 150),
          );
        });
        cleanupHandles.push(watcher);
        console.log(chalk.dim('  👀 Watching config/ for changes'));
      } catch {
        // file watch error — non-fatal
      }
    }

    const adminExtensionsDir = (preparedBundleConfig?.admin as { extensions?: { directory?: string } } | undefined)?.extensions?.directory;
    if (typeof adminExtensionsDir === 'string' && adminExtensionsDir.trim()) {
      const resolvedExtensionsDir = resolve(projectDir, adminExtensionsDir);
      if (existsSync(resolvedExtensionsDir)) {
        try {
          const watcher = watch(resolvedExtensionsDir, { recursive: true }, (_eventType, filename) => {
            if (filename && filename.split(/[\\/]/).some((part) => part.startsWith('.'))) return;
            if (extensionsDebounce) clearTimeout(extensionsDebounce);
            extensionsDebounce = setTimeout(() => {
              extensionsDebounce = null;
              if (!keepRunning || sessionSettled) return;
              onConfigChange(`admin extensions (${adminExtensionsDir})`);
            }, 250);
          });
          cleanupHandles.push(watcher);
          console.log(chalk.dim(`  👀 Watching ${adminExtensionsDir} for admin extension changes`));
        } catch {
          // watch may not support recursive on all platforms
        }
      }
    }

    if (envFile) {
      let lastEnvSignature = getPathSignature(envFile);
      try {
        const watcher = watch(dirname(envFile), (_event, filename) => {
          if (filename && filename !== basename(envFile)) return;
          if (envPathDebounce) clearTimeout(envPathDebounce);
          envPathDebounce = setTimeout(() => {
            envPathDebounce = null;
            if (!keepRunning || sessionSettled) return;
            const nextSignature = getPathSignature(envFile);
            if (nextSignature === lastEnvSignature) return;
            lastEnvSignature = nextSignature;
            onConfigChange(basename(envFile));
          }, 150);
        });
        cleanupHandles.push(watcher);
        console.log(chalk.dim(`  👀 Watching ${relative(projectDir, envFile) || envFile} for changes`));
      } catch (error) {
        console.warn('Could not watch --env-file:', (error as Error).message);
      }
    }

    console.log();

    // ─── Start Schema Editor Sidecar ───
    const sidecarPort = resolvedPorts.sidecarPort;

    try {
      const { startSidecar } = await import('../lib/dev-sidecar.js');
      const devVars = readReadyRuntimeEnv();
      const adminSecret = devVars.JWT_ADMIN_SECRET;

      if (adminSecret) {
        sidecarServer = startSidecar({
          port: sidecarPort,
          workerPort: resolvedPorts.port,
          configPath,
          projectDir,
          adminSecret,
          envFile,
          readRuntimeEnv,
        });
      } else {
        console.log(
          chalk.dim(
            '  📐 Schema Editor sidecar skipped — API server will continue to run. Provide JWT_ADMIN_SECRET to enable the local schema editor.',
          ),
        );
      }
    } catch (err) {
      console.log(
        chalk.dim('  📐 Schema Editor sidecar skipped — API server will continue to run:'),
        (err as Error).message,
      );
    }

    // ─── Start wrangler dev (with auto-restart) ───
    function refreshTempWrangler(): void {
      cleanupTempWrangler();

      let config: Record<string, unknown> | undefined;
      if (preparedBundleConfig) {
        config = preparedBundleConfig;
        preparedBundleConfig = null;
      } else {
        try {
          const envValues = readReadyRuntimeEnv();
          config = evaluateDevConfig(configPath, projectDir, envValues);
          claimPrimaryD1State(projectDir, persistence.persistTo);
          const recordTableStorage = planLocalTableStorage(projectDir, persistence.persistTo, resolveDatabaseTables(config));
          const bundle = syncAppBundle(projectDir, devBundleDir, {
            configEvaluationEnv: envValues,
            includeFrontendAssets: options.frontend,
          });
          recordTableStorage();
          writeDevBundleVars(bundle.outputDir, envValues);
          devBundleDir = bundle.outputDir;
        } catch (err) {
          const detail = (err as Error).message ?? String(err);
          const firstLine = detail.split('\n')[0];
          throw new Error(
            `Failed to evaluate flarebase.config.ts for dev runtime:\n  ${firstLine}` +
            (detail.includes('\n') ? '\n  ' + detail.split('\n').slice(1, 5).map(l => l.trim()).filter(Boolean).join('\n  ') : ''),
            { cause: err },
          );
        }
      }

      tempWranglerPath = generateTempWranglerToml(
        join(devBundleDir, 'wrangler.toml'),
        {
          bindings: resolveLocalDevBindings(config),
          requirePrimaryD1: true,
          triggerMode: 'preserve',
          rateLimitBindings: resolveDevRateLimitBindings(),
          requiredCompatibilityFlags: DEV_REQUIRED_COMPATIBILITY_FLAGS,
        },
      );
    }

    function startWrangler() {
      if (!keepRunning || sessionSettled) return;
      const recentWranglerStderr: string[] = [];
      let wranglerStderrDisplayRemainder = '';
      let wranglerStderrCaptureRemainder = '';

      try {
        refreshTempWrangler();
      } catch (err) {
        void settleSession(Object.assign(new Error((err as Error).message), {
          flarebaseCode: 'dev_runtime_config_failed',
        }));
        return;
      }
      const wranglerTool = prepareWranglerDevTool(projectDir, undefined, sidecarServer ? sidecarPort : undefined);

      const wranglerArgs = [...wranglerTool.argsPrefix, 'dev', '--port', String(resolvedPorts.port)];
      if (options.host) {
        wranglerArgs.push('--ip', options.host);
      }
      if (options.inspectorPort) {
        wranglerArgs.push('--inspector-port', String(resolvedPorts.inspectorPort));
      } else {
        wranglerArgs.push('--inspector-port', String(resolvedPorts.inspectorPort));
      }

      // Pass internal-only runtime vars to the worker.
      for (const definition of resolveWorkerCompileDefinitions()) {
        wranglerArgs.push('--define', definition);
      }
      for (const binding of resolveWorkerVarBindings(sidecarServer ? sidecarPort : undefined)) {
        wranglerArgs.push('--var', binding);
      }

      wranglerArgs.push('--persist-to', persistence.persistTo);

      if (tempWranglerPath) {
        wranglerArgs.push('--config', tempWranglerPath);
      }

      wranglerProcess = spawn(wranglerTool.command, wranglerArgs, {
        cwd: devBundleDir,
        stdio: ['inherit', 'inherit', 'pipe'],
        detached: process.platform !== 'win32',
        env: resolveWranglerDevProcessEnv(process.env),
      });

      wranglerProcess.stderr?.setEncoding('utf8');
      wranglerProcess.stderr?.on('data', (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const filtered = filterWranglerStderrChunkForDisplay(text, wranglerStderrDisplayRemainder);
        wranglerStderrDisplayRemainder = filtered.remainder;
        if (!filtered.display) return;

        process.stderr.write(filtered.display);
        wranglerStderrCaptureRemainder = appendRecentOutputChunk(
          recentWranglerStderr,
          filtered.display,
          wranglerStderrCaptureRemainder,
        );
      });

      // Wrap wrangler process errors with FlareBase-specific guidance so users
      // don't have to decipher raw wrangler/Miniflare output on their own.
      wranglerProcess.on('error', (err) => {
        void settleSession(Object.assign(new Error(err.message), {
          flarebaseCode: 'wrangler_dev_start_failed',
        }));
      });

      wranglerProcess.on('exit', (code) => {
        const shouldRespawn = restartRequested;
        restartRequested = false;
        const finalDisplay = flushWranglerStderrDisplayRemainder(wranglerStderrDisplayRemainder);
        wranglerStderrDisplayRemainder = '';
        if (finalDisplay) {
          process.stderr.write(finalDisplay);
          wranglerStderrCaptureRemainder = appendRecentOutputChunk(
            recentWranglerStderr,
            finalDisplay,
            wranglerStderrCaptureRemainder,
          );
        }
        flushRecentOutputRemainder(recentWranglerStderr, wranglerStderrCaptureRemainder);
        wranglerStderrCaptureRemainder = '';
        cleanupTempWrangler();
        if (shouldRespawn && keepRunning && !sessionSettled) {
          // Config change triggered restart → respawn wrangler
          if (respawnTimer) clearTimeout(respawnTimer);
          respawnTimer = setTimeout(() => {
            respawnTimer = null;
            if (!keepRunning || sessionSettled) return;
            startWrangler();
          }, 500);
        } else {
          if (keepRunning) {
            if (code && code !== 0) {
              void settleSession(Object.assign(new Error(`Wrangler exited with code ${code}.`), {
                flarebaseCode: 'wrangler_dev_exit',
                exitCode: code,
                diagnostics: [...recentWranglerStderr],
              }));
              return;
            }
            void settleSession();
          } else {
            void settleSession(
              interruptionSignal
                ? new CommanderError(130, interruptionSignal, '')
                : undefined,
            );
          }
        }
      });


    }

    startWrangler();

    // Auto-open admin dashboard when server is ready
    if (options.open) {
      waitForServer(resolvedPorts.port).then((ready) => {
        if (ready) {
          const url = localAdminUrl;
          console.log(chalk.green('✓'), `Opening ${chalk.cyan(url)}`);
          openBrowser(url);
        }
      });
    }

    // Forward signals → clean shutdown
    const handleSigint = () => {
      keepRunning = false;
      interruptionSignal = 'SIGINT';
      restartRequested = false;
      if (wranglerProcess) {
        void terminateChildProcessTree(wranglerProcess, 'SIGINT');
      } else {
        void settleSession(new CommanderError(130, 'SIGINT', ''));
      }
    };
    const handleSigterm = () => {
      keepRunning = false;
      interruptionSignal = 'SIGTERM';
      restartRequested = false;
      if (wranglerProcess) {
        void terminateChildProcessTree(wranglerProcess, 'SIGTERM');
      } else {
        void settleSession(new CommanderError(130, 'SIGTERM', ''));
      }
    };
    process.on('SIGINT', handleSigint);
    process.on('SIGTERM', handleSigterm);

    try {
      await sessionDone;
    } catch (error) {
      process.off('SIGINT', handleSigint);
      process.off('SIGTERM', handleSigterm);
      if (error instanceof CommanderError || isCliStructuredError(error)) throw error;

      const devError = error as Error & { flarebaseCode?: string; exitCode?: number; diagnostics?: string[] };
      if (devError.flarebaseCode === 'dev_runtime_config_failed') {
        raiseCliError({
          code: 'dev_runtime_config_failed',
          message: devError.message,
          hint: 'Check flarebase.config.ts and the generated wrangler runtime config, then retry.',
        });
      }
      if (devError.flarebaseCode === 'wrangler_dev_start_failed') {
        raiseCliError({
          code: 'wrangler_dev_start_failed',
          message: `Failed to start wrangler dev: ${devError.message}`,
          hint: devError.message.includes('ENOENT')
            ? 'Wrangler binary not found. Run `npm install` and ensure wrangler is installed.'
            : 'Check your wrangler.toml and flarebase.config.ts, then retry `npm run flarebase -- dev`.',
        });
      }
      if (devError.flarebaseCode === 'wrangler_dev_exit') {
        raiseCliError({
          code: 'wrangler_dev_exit',
          message: devError.message,
          hint: inferWranglerDevExitHint(devError.diagnostics ?? []),
          details: devError.diagnostics?.length ? devError.diagnostics : undefined,
        }, devError.exitCode ?? 1);
      }
      throw error;
    }

    process.off('SIGINT', handleSigint);
    process.off('SIGTERM', handleSigterm);
  });

export const _devInternals = {
  rebuildFunctionsRegistry,
  getPathSignature,
  listConfigWatchFiles,
  parsePort,
  getPortReservationPath,
  findAndReservePort,
  findAvailablePort,
  isPortAvailable,
  resolveDevPorts,
  reserveDevPorts,
  resolveDevPersistence,
  resolveWorkerVarBindings,
  resolveWorkerCompileDefinitions,
  assertNoLocalDevBuildMarker,
  sanitizeIsolationName,
  ensureDevJwtSecrets,
  collectDevRuntimeConfigEnv,
  serializeDevBundleVars,
  writeDevBundleVars,
  resolveWranglerDevProcessEnv,
  requiredDevCompatibilityFlags: DEV_REQUIRED_COMPATIBILITY_FLAGS,
  evaluateDevConfig,
  resolveDevRateLimitBindings,
  appendRecentOutputChunk,
  inferWranglerDevExitHint,
  shouldSuppressWranglerStderrLine,
  filterWranglerStderrChunkForDisplay,
};
