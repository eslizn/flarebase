import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { materializeConfig, resolveDatabaseTables, type FlareBaseConfig, type PluginInstance } from '@flarebase/shared';
import { buildBundleWithEsbuild } from './node-tools.js';
import { readWranglerMain, setWranglerMain } from './cloudflare-wrangler-resources.js';
import { loadConfigSafe } from './load-config.js';
import type { FrontendConfigLike } from './frontend-config.js';
import {
  buildDefaultWranglerToml,
  deriveProjectSlug,
  ensureRuntimeScaffold,
  getRuntimeRoot,
  getRuntimeServerSrcDir,
  type RuntimeDependencyProfile,
  writeRuntimeConfigShim,
} from './runtime-scaffold.js';
import {
  generateFunctionRegistry,
  scanFunctions,
  validateRouteNames,
  type ScannedFunction,
} from './function-registry.js';
import {
  assertNoProtectedWranglerRuntimeSelectors,
  normalizeLegacyFlareBaseAssetsDirectory,
  configureTableStorageWrangler,
} from './deploy-shared.js';
import {
  buildManagedScheduleManifest,
  type ManagedScheduleManifest,
} from './managed-schedules.js';

const FLAREBASE_CONFIG_FILES = ['flarebase.config.ts', 'flarebase.config.js'];
const FLAREBASE_TEST_CONFIG_FILES = ['flarebase.test.config.ts', 'flarebase.test.config.js'];
const SELF_HOST_ASSET_ROOT = '.flarebase/self-host';
const SELF_HOST_GATEWAY_ASSET = `${SELF_HOST_ASSET_ROOT}/self-host-gateway.mjs` as const;
const SELF_HOST_SCHEDULE_SUPERVISOR_ASSET = `${SELF_HOST_ASSET_ROOT}/self-host-schedule-supervisor.mjs` as const;
const SELF_HOST_DOCKER_ENTRYPOINT_ASSET = `${SELF_HOST_ASSET_ROOT}/self-host-docker-entrypoint.mjs` as const;
const SELF_HOST_WRANGLER_RUNTIME_ASSET = `${SELF_HOST_ASSET_ROOT}/self-host-wrangler-runtime.mjs` as const;
const SELF_HOST_PROXY_WORKER_ASSET = `${SELF_HOST_ASSET_ROOT}/self-host-proxy-worker.js` as const;
const DEFAULT_WORKER_ENTRY = '.flarebase/runtime/server/src/index.ts';
const BUNDLED_WORKER_ENTRY = '.flarebase/runtime/server/bundle/worker/index.js';
type AppWorkerEntry = typeof DEFAULT_WORKER_ENTRY | typeof BUNDLED_WORKER_ENTRY;

export interface FlareBaseSelfHostAssetManifest<Path extends string = string> {
  path: Path;
  digest: `sha256:${string}`;
  bytes: number;
}

export interface FlareBaseSelfHostManifest {
  schemaVersion: 1;
  generation: `sha256:${string}`;
  gateway: FlareBaseSelfHostAssetManifest<typeof SELF_HOST_GATEWAY_ASSET>;
  scheduleSupervisor: FlareBaseSelfHostAssetManifest<typeof SELF_HOST_SCHEDULE_SUPERVISOR_ASSET>;
  dockerEntrypoint: FlareBaseSelfHostAssetManifest<typeof SELF_HOST_DOCKER_ENTRYPOINT_ASSET>;
  wranglerRuntime: FlareBaseSelfHostAssetManifest<typeof SELF_HOST_WRANGLER_RUNTIME_ASSET>;
  proxyWorker: FlareBaseSelfHostAssetManifest<typeof SELF_HOST_PROXY_WORKER_ASSET>;
}

export interface FlareBaseAppManifest {
  schemaVersion: 1;
  format: 'app-bundle';
  /** Digest of the complete immutable bundle generation. */
  generation: `sha256:${string}`;
  createdAt: string;
  projectName: string;
  configFile: string;
  outputDir: string;
  frontend: {
    enabled: boolean;
    directory?: string;
    mountPath?: string;
    spaFallback?: boolean;
    headers?: Record<string, string>;
  };
  runtime: {
    root: '.flarebase/runtime/server';
    serverEntry: AppWorkerEntry;
    assetsDir: '.flarebase/runtime/server/app-assets';
    bundleDir: '.flarebase/runtime/server/bundle';
    registry: '.flarebase/runtime/server/src/_functions-registry.ts';
  };
  config: {
    module: '.flarebase/runtime/server/bundle/config/flarebase.config.bundle.js';
    testModule?: '.flarebase/runtime/server/bundle/config/flarebase.test.config.bundle.js';
  };
  functions: {
    count: number;
    root: '.flarebase/runtime/server/bundle/functions';
  };
  schedules: ManagedScheduleManifest;
  selfHost: FlareBaseSelfHostManifest;
}

export interface CreateAppBundleOptions {
  outputDir?: string;
  overwrite?: boolean;
  injectedEnv?: Record<string, string>;
  /** Exact environment used only while evaluating config metadata. */
  configEvaluationEnv?: NodeJS.ProcessEnv;
  /** @internal The verified published Wrangler migration prefix for this deployment. */
  tableStorageMigrationOrder?: readonly string[];
  portableDependencies?: boolean;
  dependencyProfile?: RuntimeDependencyProfile;
  /** Test-only fault hook for coherent publication boundary coverage. */
  publicationFaultInjector?: (point: AppBundlePublicationPoint) => void;
  /** @internal Add pack/Docker-owned files before the immutable generation is published. */
  stagedGenerationFinalizer?: (
    stagingDir: string,
    preliminaryManifest: FlareBaseAppManifest,
  ) => void;
}

export type AppBundlePublicationPoint =
  | 'after-runtime-scaffold'
  | 'after-self-host-assets'
  | 'after-manifest-write'
  | 'after-generation-fsync'
  | 'before-current-pointer-rename'
  | 'after-previous-rename'
  | 'after-generation-rename';

export interface CreateAppBundleResult {
  format: 'app-bundle';
  projectDir: string;
  outputDir: string;
  manifestPath: string;
  manifest: FlareBaseAppManifest;
  /** The exact filesystem registry scan used for bundling and manifest generation. */
  functions: ScannedFunction[];
}

function hasFlareBaseConfig(dir: string): boolean {
  return FLAREBASE_CONFIG_FILES.some((name) => existsSync(resolve(dir, name)));
}

function hasFlareBaseCliScript(script: string): boolean {
  return /(^|\s)(npx\s+)?flarebase\b/.test(script) || script.includes('packages/cli/dist/index.js');
}

function hasFlareBasePackageMarker(dir: string): boolean {
  const packageJsonPath = resolve(dir, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return false;
  }

  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as {
      scripts?: Record<string, unknown>;
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const scripts = pkg.scripts ?? {};
    const dependencies = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };

    if (Object.values(scripts).some((value) => typeof value === 'string' && hasFlareBaseCliScript(value))) {
      return true;
    }

    return ['flarebase', '@flarebase/cli', '@flarebase/shared'].some(
      (name) => typeof dependencies[name] === 'string',
    );
  } catch {
    return false;
  }
}

export function findAppProjectRoot(startDir = resolve('.')): string {
  let dir = startDir;
  while (true) {
    if (hasFlareBaseConfig(dir) || hasFlareBasePackageMarker(dir)) {
      return dir;
    }

    const parent = resolve(dir, '..');
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return startDir;
}

function resolveConfigFile(projectDir: string): string | null {
  return FLAREBASE_CONFIG_FILES.find((name) => existsSync(join(projectDir, name))) ?? null;
}

function resolveTestConfigFile(projectDir: string): string | null {
  return FLAREBASE_TEST_CONFIG_FILES.find((name) => existsSync(join(projectDir, name))) ?? null;
}

function resolveAppBundleOutputDir(projectDir: string, explicitOutputDir?: string): string {
  if (explicitOutputDir) {
    return resolve(projectDir, explicitOutputDir);
  }

  return join(projectDir, 'dist', 'flarebase-app');
}

function ensureExistingOutputDir(outputDir: string): void {
  mkdirSync(outputDir, { recursive: true });
}

function writeFileAtomic(path: string, content: string): void {
  const stagingPath = `${path}.sync-${process.pid}-${randomBytes(6).toString('hex')}`;
  const previousPath = `${path}.previous-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(stagingPath, content, 'utf-8');
    try {
      renameSync(stagingPath, path);
    } catch (error) {
      if (process.platform !== 'win32' || !existsSync(path)) throw error;
      renameSync(path, previousPath);
      try {
        renameSync(stagingPath, path);
      } catch (replacementError) {
        renameSync(previousPath, path);
        throw replacementError;
      }
      rmSync(previousPath, { force: true });
    }
  } finally {
    rmSync(stagingPath, { force: true });
    rmSync(previousPath, { force: true });
  }
}

function resolveSelfHostGatewaySource(): string {
  return fileURLToPath(new URL('../templates/self-host/self-host-gateway.mjs', import.meta.url));
}

function resolveSelfHostScheduleSupervisorSource(): string {
  const compiledPath = fileURLToPath(new URL('./self-host-schedule-supervisor.js', import.meta.url));
  if (existsSync(compiledPath)) return compiledPath;

  const sourcePath = fileURLToPath(new URL('./self-host-schedule-supervisor.ts', import.meta.url));
  if (existsSync(sourcePath)) return sourcePath;

  throw new Error('Could not resolve the self-host schedule supervisor source.');
}

function resolveSelfHostDockerEntrypointSource(): string {
  return fileURLToPath(new URL('../templates/self-host/self-host-docker-entrypoint.mjs', import.meta.url));
}

function resolveSelfHostWranglerRuntimeSource(): string {
  return fileURLToPath(new URL('../templates/self-host/self-host-wrangler-runtime.mjs', import.meta.url));
}

function resolveSelfHostProxyWorkerSource(): string {
  return fileURLToPath(new URL('../templates/flarebase-dev-proxy-worker.js', import.meta.url));
}

function selfHostAssetManifest<Path extends string>(
  path: Path,
  content: Buffer,
): FlareBaseSelfHostAssetManifest<Path> {
  return {
    path,
    digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    bytes: content.byteLength,
  };
}

function replaceSelfHostRuntimeAssets(outputDir: string): FlareBaseSelfHostManifest {
  const flarebaseDir = join(outputDir, '.flarebase');
  const liveDir = join(outputDir, SELF_HOST_ASSET_ROOT);
  const nonce = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const stagingDir = join(flarebaseDir, `.self-host.sync-${nonce}`);
  const previousDir = join(flarebaseDir, `.self-host.previous-${nonce}`);
  let previousMoved = false;
  let replacementInstalled = false;

  mkdirSync(stagingDir, { recursive: true });
  try {
    writeFileSync(
      join(stagingDir, 'self-host-gateway.mjs'),
      readFileSync(resolveSelfHostGatewaySource()),
    );
    buildBundleWithEsbuild(
      resolveSelfHostScheduleSupervisorSource(),
      join(stagingDir, 'self-host-schedule-supervisor.mjs'),
      dirname(resolveSelfHostScheduleSupervisorSource()),
    );
    writeFileSync(
      join(stagingDir, 'self-host-docker-entrypoint.mjs'),
      readFileSync(resolveSelfHostDockerEntrypointSource()),
    );
    writeFileSync(
      join(stagingDir, 'self-host-wrangler-runtime.mjs'),
      readFileSync(resolveSelfHostWranglerRuntimeSource()),
    );
    writeFileSync(
      join(stagingDir, 'self-host-proxy-worker.js'),
      readFileSync(resolveSelfHostProxyWorkerSource()),
    );

    const gatewayContent = readFileSync(join(stagingDir, 'self-host-gateway.mjs'));
    const supervisorContent = readFileSync(join(stagingDir, 'self-host-schedule-supervisor.mjs'));
    const dockerEntrypointContent = readFileSync(join(stagingDir, 'self-host-docker-entrypoint.mjs'));
    const wranglerRuntimeContent = readFileSync(join(stagingDir, 'self-host-wrangler-runtime.mjs'));
    const proxyWorkerContent = readFileSync(join(stagingDir, 'self-host-proxy-worker.js'));
    const assets = {
      gateway: selfHostAssetManifest(SELF_HOST_GATEWAY_ASSET, gatewayContent),
      scheduleSupervisor: selfHostAssetManifest(
        SELF_HOST_SCHEDULE_SUPERVISOR_ASSET,
        supervisorContent,
      ),
      dockerEntrypoint: selfHostAssetManifest(
        SELF_HOST_DOCKER_ENTRYPOINT_ASSET,
        dockerEntrypointContent,
      ),
      wranglerRuntime: selfHostAssetManifest(
        SELF_HOST_WRANGLER_RUNTIME_ASSET,
        wranglerRuntimeContent,
      ),
      proxyWorker: selfHostAssetManifest(
        SELF_HOST_PROXY_WORKER_ASSET,
        proxyWorkerContent,
      ),
    };
    const generation = `sha256:${createHash('sha256').update(JSON.stringify({
      schemaVersion: 1,
      assets,
    })).digest('hex')}` as const;

    if (existsSync(liveDir)) {
      renameSync(liveDir, previousDir);
      previousMoved = true;
    }

    try {
      renameSync(stagingDir, liveDir);
      replacementInstalled = true;
    } catch (error) {
      if (previousMoved) renameSync(previousDir, liveDir);
      throw error;
    }

    if (previousMoved) rmSync(previousDir, { recursive: true, force: true });
    return { schemaVersion: 1, generation, ...assets };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    if (replacementInstalled) rmSync(previousDir, { recursive: true, force: true });
  }
}

function getRuntimeBundleDir(projectDir: string): string {
  return join(getRuntimeRoot(projectDir), 'bundle');
}

function getBundledConfigModulePath(projectDir: string): string {
  return join(getRuntimeBundleDir(projectDir), 'config', 'flarebase.config.bundle.js');
}

function getBundledTestConfigModulePath(projectDir: string): string {
  return join(getRuntimeBundleDir(projectDir), 'config', 'flarebase.test.config.bundle.js');
}

function getBundledFunctionsDir(projectDir: string): string {
  return join(getRuntimeBundleDir(projectDir), 'functions');
}

function ensureOutputWranglerToml(outputDir: string, projectSlug: string): void {
  writeFileSync(join(outputDir, 'wrangler.toml'), buildDefaultWranglerToml(undefined, projectSlug), 'utf-8');
}

function bundleProjectWorker(projectDir: string, outputDir: string, main: string): void {
  const root = realpathSync(projectDir);
  const source = realpathSync(resolve(root, main));
  const localPath = relative(root, source);
  if (isAbsolute(localPath) || localPath === '..' || localPath.startsWith(`..${sep}`)) {
    throw new Error('The Wrangler main entry must be a path inside the FlareBase project.');
  }

  // Use the matching location in the source project for esbuild's relative
  // imports. The generated runtime itself is supplied by the staged bundle.
  const bundle = buildSync({
    absWorkingDir: root,
    entryPoints: [source],
    outfile: join(root, BUNDLED_WORKER_ENTRY),
    bundle: true,
    format: 'esm',
    platform: 'node',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', join(getRuntimeServerSrcDir(root), '*')],
    write: false,
    logLevel: 'silent',
  });
  if (bundle.outputFiles.length !== 1) {
    throw new Error('The FlareBase application Worker must bundle to a single JavaScript module.');
  }
  const output = join(outputDir, BUNDLED_WORKER_ENTRY);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, bundle.outputFiles[0].contents);
}

function stageProjectWranglerToml(projectDir: string, outputDir: string): AppWorkerEntry {
  const sourceWranglerPath = join(projectDir, 'wrangler.toml');
  if (!existsSync(sourceWranglerPath)) {
    ensureOutputWranglerToml(outputDir, deriveProjectSlug(projectDir));
    return DEFAULT_WORKER_ENTRY;
  }

  const sourceWranglerToml = readFileSync(sourceWranglerPath, 'utf-8');
  assertNoProtectedWranglerRuntimeSelectors(sourceWranglerToml);
  const { normalized } = normalizeLegacyFlareBaseAssetsDirectory(sourceWranglerToml);
  const main = readWranglerMain(normalized);
  const outputWranglerPath = join(outputDir, 'wrangler.toml');
  if (!main || resolve(projectDir, main) === resolve(projectDir, DEFAULT_WORKER_ENTRY)) {
    writeFileSync(outputWranglerPath, normalized, 'utf-8');
    return DEFAULT_WORKER_ENTRY;
  }

  bundleProjectWorker(projectDir, outputDir, main);
  writeFileSync(outputWranglerPath, setWranglerMain(normalized, BUNDLED_WORKER_ENTRY), 'utf-8');
  return BUNDLED_WORKER_ENTRY;
}

function bundleConfigModule(projectDir: string, outputDir: string, configFile: string): void {
  const outputPath = getBundledConfigModulePath(outputDir);
  mkdirSync(dirname(outputPath), { recursive: true });
  buildBundleWithEsbuild(join(projectDir, configFile), outputPath, projectDir);
}

function bundleTestConfigModule(projectDir: string, outputDir: string, testConfigFile: string | null): boolean {
  if (!testConfigFile) {
    return false;
  }

  const outputPath = getBundledTestConfigModulePath(outputDir);
  mkdirSync(dirname(outputPath), { recursive: true });
  buildBundleWithEsbuild(join(projectDir, testConfigFile), outputPath, projectDir);
  return true;
}

function replaceBundledConfigModules(
  projectDir: string,
  outputDir: string,
  configFile: string,
  testConfigFile: string | null,
): boolean {
  rmSync(join(getRuntimeBundleDir(outputDir), 'config'), { recursive: true, force: true });
  bundleConfigModule(projectDir, outputDir, configFile);
  return bundleTestConfigModule(projectDir, outputDir, testConfigFile);
}

function bundleFunctionModules(
  projectDir: string,
  bundledFunctionsDir: string,
  plugins?: readonly PluginInstance[],
): ScannedFunction[] {
  const projectFunctionsDir = join(projectDir, 'functions');
  if (!existsSync(projectFunctionsDir)) {
    return [];
  }

  const functions = scanFunctions(projectFunctionsDir);
  validateRouteNames(functions, plugins);

  mkdirSync(bundledFunctionsDir, { recursive: true });

  for (const fn of functions) {
    const sourcePath = join(projectFunctionsDir, fn.relativePath);
    const outputPath = join(
      bundledFunctionsDir,
      fn.relativePath.replace(/\.ts$/, '.js'),
    );
    mkdirSync(dirname(outputPath), { recursive: true });
    buildBundleWithEsbuild(sourcePath, outputPath, projectDir, {
      external: ['node:*', 'cloudflare:*'],
    });
  }

  return functions;
}

function replaceBundledFunctionModules(
  projectDir: string, outputDir: string, plugins?: readonly PluginInstance[],
): ScannedFunction[] {
  const bundledFunctionsDir = getBundledFunctionsDir(outputDir);
  const stagingDir = `${bundledFunctionsDir}.sync-${process.pid}-${randomBytes(6).toString('hex')}`;

  try {
    // Build the complete replacement away from Wrangler's live import paths.
    // A failed compile must leave every currently-served function in place.
    const functions = bundleFunctionModules(projectDir, stagingDir, plugins);
    mkdirSync(bundledFunctionsDir, { recursive: true });

    // Each completed module replaces its live twin in one filesystem rename.
    // New routes remain unused until the registry swap below; removed routes
    // remain available to the old registry until pruning after that swap.
    for (const fn of functions) {
      const relativeOutputPath = fn.relativePath.replace(/\.ts$/, '.js');
      const stagedPath = join(stagingDir, relativeOutputPath);
      const livePath = join(bundledFunctionsDir, relativeOutputPath);
      mkdirSync(dirname(livePath), { recursive: true });
      renameSync(stagedPath, livePath);
    }

    return functions;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function writeBundledFunctionRegistry(outputDir: string, functions: ScannedFunction[]): void {
  const registryPath = join(getRuntimeServerSrcDir(outputDir), '_functions-registry.ts');
  const stagingPath = `${registryPath}.sync-${process.pid}-${randomBytes(6).toString('hex')}.ts`;
  const bundledFunctionsDir = getBundledFunctionsDir(outputDir);

  try {
    generateFunctionRegistry(functions, stagingPath, {
      configImportPath: './generated-config.js',
      functionsImportBasePath: relative(dirname(registryPath), bundledFunctionsDir).replace(/\\/g, '/'),
      resolveFunctionImportPath: (fn, baseImportPath) => `${baseImportPath}/${fn.relativePath.replace(/\.ts$/, '.js')}`,
    });
    renameSync(stagingPath, registryPath);
  } finally {
    rmSync(stagingPath, { force: true });
  }
}

function pruneBundledFunctionModules(outputDir: string, functions: ScannedFunction[]): void {
  const bundledFunctionsDir = getBundledFunctionsDir(outputDir);
  if (!existsSync(bundledFunctionsDir)) return;
  const expected = new Set(functions.map((fn) => fn.relativePath.replace(/\.ts$/, '.js')));

  const prune = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (prune(path)) rmSync(path, { recursive: true, force: true });
        continue;
      }
      const relativePath = relative(bundledFunctionsDir, path).replace(/\\/g, '/');
      if (!expected.has(relativePath)) rmSync(path, { force: true });
    }
    return readdirSync(dir).length === 0;
  };

  prune(bundledFunctionsDir);
}

/**
 * Refresh only user function modules and their registry for a live dev bundle.
 * Function-source saves must not recopy the runtime scaffold or frontend
 * assets: Wrangler can keep serving the current SPA while the staged function
 * build completes and swaps into place.
 */
export function syncAppBundleFunctions(
  projectDir: string,
  outputDir: string,
  plugins?: readonly PluginInstance[],
): ScannedFunction[] {
  ensureExistingOutputDir(outputDir);
  const functions = replaceBundledFunctionModules(projectDir, outputDir, plugins);
  writeBundledFunctionRegistry(outputDir, functions);
  pruneBundledFunctionModules(outputDir, functions);
  return functions;
}

function buildAppManifest(
  projectDir: string,
  outputDir: string,
  configFile: string,
  config: Record<string, unknown> & { frontend?: FrontendConfigLike },
  functions: ScannedFunction[],
  hasTestConfigModule: boolean,
  schedules: ManagedScheduleManifest,
  selfHost: FlareBaseSelfHostManifest,
  serverEntry: AppWorkerEntry,
  generation: `sha256:${string}`,
): FlareBaseAppManifest {
  return {
    schemaVersion: 1,
    format: 'app-bundle',
    generation,
    createdAt: new Date().toISOString(),
    projectName: deriveProjectSlug(projectDir),
    configFile,
    outputDir,
    frontend: config.frontend
      ? {
        enabled: true,
        directory: config.frontend.directory,
        ...(config.frontend.mountPath ? { mountPath: config.frontend.mountPath } : {}),
        ...(typeof config.frontend.spaFallback === 'boolean' ? { spaFallback: config.frontend.spaFallback } : {}),
        ...(config.frontend.headers ? { headers: config.frontend.headers } : {}),
      }
      : { enabled: false },
    runtime: {
      root: '.flarebase/runtime/server',
      serverEntry,
      assetsDir: '.flarebase/runtime/server/app-assets',
      bundleDir: '.flarebase/runtime/server/bundle',
      registry: '.flarebase/runtime/server/src/_functions-registry.ts',
    },
    config: {
      module: '.flarebase/runtime/server/bundle/config/flarebase.config.bundle.js',
      ...(hasTestConfigModule
        ? { testModule: '.flarebase/runtime/server/bundle/config/flarebase.test.config.bundle.js' as const }
        : {}),
    },
    functions: {
      count: functions.length,
      root: '.flarebase/runtime/server/bundle/functions',
    },
    schedules,
    selfHost,
  };
}

function hashAppBundleTree(root: string): `sha256:${string}` {
  const hash = createHash('sha256');
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relativePath = relative(root, path).replace(/\\/g, '/');
      if (relativePath === 'flarebase-app.json') continue;
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        hash.update(`L\0${relativePath}\0${readlinkSync(path)}\0`);
      } else if (info.isDirectory()) {
        hash.update(`D\0${relativePath}\0`);
        visit(path);
      } else if (info.isFile()) {
        hash.update(`F\0${relativePath}\0${info.size}\0`);
        hash.update(readFileSync(path));
        hash.update('\0');
      } else {
        throw new Error(`App bundle contains an unsupported filesystem entry: ${path}`);
      }
    }
  };
  visit(root);
  return `sha256:${hash.digest('hex')}`;
}

function syncFileOrDirectory(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, 'r');
    fsyncSync(descriptor);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function syncGenerationTree(root: string): void {
  const directories: string[] = [];
  const visit = (directory: string): void => {
    directories.push(directory);
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (info.isDirectory()) visit(path);
      else if (info.isFile()) syncFileOrDirectory(path);
    }
  };
  visit(root);
  for (const directory of directories.reverse()) syncFileOrDirectory(directory);
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function prepareAppBundlePublication(outputDir: string): void {
  const parent = dirname(outputDir);
  const outputName = basename(outputDir);
  const generationsDir = join(parent, `.${outputName}.generations`);
  const removeDeadOwnerEntries = (prefix: string): void => {
    for (const entry of readdirSync(parent)) {
      if (!entry.startsWith(prefix)) continue;
      const pid = Number(entry.slice(prefix.length).split('-', 1)[0]);
      if (pid === process.pid || processIsAlive(pid)) continue;
      rmSync(join(parent, entry), { recursive: true, force: true });
    }
  };
  removeDeadOwnerEntries(`.${outputName}.sync-`);
  removeDeadOwnerEntries(`.${outputName}.current-`);

  if (existsSync(outputDir) || !existsSync(generationsDir)) return;
  const legacy = readdirSync(generationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('legacy-'))
    .map((entry) => join(generationsDir, entry.name))
    .filter((path) => existsSync(join(path, 'flarebase-app.json')))
    .sort((left, right) => lstatSync(right).mtimeMs - lstatSync(left).mtimeMs)[0];
  if (!legacy) return;

  const recoveryPointer = join(
    parent,
    `.${outputName}.current-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  symlinkSync(relative(parent, legacy), recoveryPointer, 'dir');
  renameSync(recoveryPointer, outputDir);
  syncFileOrDirectory(parent);
}

function computeAppBundleGeneration(
  outputDir: string,
  scheduleDigest: `sha256:${string}`,
  selfHostGeneration: `sha256:${string}`,
): `sha256:${string}` {
  const tree = hashAppBundleTree(outputDir);
  return `sha256:${createHash('sha256').update(JSON.stringify({
    schemaVersion: 1,
    tree,
    scheduleDigest,
    selfHostGeneration,
  })).digest('hex')}`;
}

function buildAppBundleGeneration(
  projectDir: string,
  outputDir: string,
  publishedOutputDir: string,
  options: Omit<CreateAppBundleOptions, 'outputDir' | 'overwrite'> = {},
): CreateAppBundleResult {
  const configFile = resolveConfigFile(projectDir);
  if (!configFile) {
    throw new Error(`No FlareBase config file found in ${projectDir}. Expected one of: ${FLAREBASE_CONFIG_FILES.join(', ')}.`);
  }

  ensureExistingOutputDir(outputDir);

  const config = materializeConfig(loadConfigSafe(configFile, projectDir, {
    ...(options.configEvaluationEnv ? { env: options.configEvaluationEnv } : {}),
  }) as FlareBaseConfig) as Record<string, unknown> & {
    frontend?: FrontendConfigLike;
    plugins?: PluginInstance[];
    release?: boolean;
    captcha?: unknown;
  };
  if (
    config.release === true
    && config.captcha
    && typeof config.captcha === 'object'
    && !Array.isArray(config.captcha)
    && Object.prototype.hasOwnProperty.call(config.captcha, 'secretKey')
  ) {
    throw new Error(
      'Release CAPTCHA cannot bundle captcha.secretKey. Remove it from '
      + 'flarebase.config.ts and provide TURNSTILE_SECRET as a runtime secret.',
    );
  }
  const testConfigFile = resolveTestConfigFile(projectDir);
  const hasTestConfigModule = Boolean(testConfigFile);

  ensureRuntimeScaffold(outputDir, {
    frontend: config.frontend ?? undefined,
    frontendProjectDir: projectDir,
    dependencyProjectDir: projectDir,
    configImportPath: '../bundle/config/flarebase.config.bundle.js',
    testConfigImportPath: hasTestConfigModule
      ? './bundle/config/flarebase.test.config.bundle.js'
      : './src/generated-config.ts',
    dependencyMode: options.portableDependencies ? 'copy' : 'symlink',
    dependencyProfile: options.portableDependencies
      ? (options.dependencyProfile ?? 'portable')
      : undefined,
  });
  options.publicationFaultInjector?.('after-runtime-scaffold');
  if (options.injectedEnv && Object.keys(options.injectedEnv).length > 0) {
    writeRuntimeConfigShim(outputDir, options.injectedEnv, {
      importPath: '../bundle/config/flarebase.config.bundle.js',
    });
  }

  const hasBundledTestConfigModule = replaceBundledConfigModules(
    projectDir,
    outputDir,
    configFile,
    testConfigFile,
  );
  const functions = syncAppBundleFunctions(projectDir, outputDir, config.plugins);
  const serverEntry = stageProjectWranglerToml(projectDir, outputDir);
  if (Object.values(resolveDatabaseTables(config as FlareBaseConfig)).some(table => table.storage === 'do')
    || options.tableStorageMigrationOrder?.length) {
    configureTableStorageWrangler(join(outputDir, 'wrangler.toml'), options.tableStorageMigrationOrder);
  }

  const selfHost = replaceSelfHostRuntimeAssets(outputDir);
  options.publicationFaultInjector?.('after-self-host-assets');
  const schedules = buildManagedScheduleManifest(functions, config);
  const preliminaryGeneration = computeAppBundleGeneration(
    outputDir,
    schedules.digest,
    selfHost.generation,
  );
  let manifest = buildAppManifest(
    projectDir,
    publishedOutputDir,
    configFile,
    config,
    functions,
    hasBundledTestConfigModule,
    schedules,
    selfHost,
    serverEntry,
    preliminaryGeneration,
  );
  const manifestPath = join(outputDir, 'flarebase-app.json');
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  options.stagedGenerationFinalizer?.(outputDir, manifest);
  const generation = computeAppBundleGeneration(
    outputDir,
    schedules.digest,
    selfHost.generation,
  );
  if (generation !== preliminaryGeneration) {
    manifest = buildAppManifest(
      projectDir,
      publishedOutputDir,
      configFile,
      config,
      functions,
      hasBundledTestConfigModule,
      schedules,
      selfHost,
      serverEntry,
      generation,
    );
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  options.publicationFaultInjector?.('after-manifest-write');

  return {
    format: 'app-bundle',
    projectDir,
    outputDir: publishedOutputDir,
    manifestPath: join(publishedOutputDir, 'flarebase-app.json'),
    manifest,
    functions,
  };
}

function publishAppBundleGeneration(
  outputDir: string,
  stagingDir: string,
  faultInjector?: (point: AppBundlePublicationPoint) => void,
): void {
  const parent = dirname(outputDir);
  const outputName = basename(outputDir);
  const generationsDir = join(parent, `.${outputName}.generations`);
  const manifest = JSON.parse(readFileSync(join(stagingDir, 'flarebase-app.json'), 'utf8')) as {
    generation?: unknown;
  };
  if (typeof manifest.generation !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(manifest.generation)) {
    throw new Error('Staged app bundle is missing its immutable generation digest.');
  }
  const generationDir = join(
    generationsDir,
    `${manifest.generation.slice('sha256:'.length)}-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  const pointerPath = join(
    parent,
    `.${outputName}.current-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  const legacyDir = join(
    generationsDir,
    `legacy-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  let generationMoved = false;
  let pointerPublished = false;
  let previousCurrentTarget: string | null = (
    existsSync(outputDir) && lstatSync(outputDir).isSymbolicLink()
  ) ? realpathSync(outputDir) : null;
  try {
    mkdirSync(generationsDir, { recursive: true });
    renameSync(stagingDir, generationDir);
    generationMoved = true;
    syncGenerationTree(generationDir);
    syncFileOrDirectory(generationsDir);
    faultInjector?.('after-generation-fsync');

    symlinkSync(relative(parent, generationDir), pointerPath, 'dir');
    syncFileOrDirectory(parent);
    faultInjector?.('before-current-pointer-rename');

    if (existsSync(outputDir) && !lstatSync(outputDir).isSymbolicLink()) {
      // One-time migration from the legacy directory publisher. Its complete
      // generation is retained for deterministic recovery if the process dies
      // before the current pointer rename below.
      renameSync(outputDir, legacyDir);
      previousCurrentTarget = realpathSync(legacyDir);
      syncFileOrDirectory(generationsDir);
      faultInjector?.('after-previous-rename');
    }
    renameSync(pointerPath, outputDir);
    pointerPublished = true;
    syncFileOrDirectory(parent);
    faultInjector?.('after-generation-rename');

    // Keep the current and one prior generation so readers that resolved the
    // old pointer before publication cannot lose files mid-read. Interrupted
    // cleanup is harmless because no generation is mutable after publication.
    const currentTarget = realpathSync(outputDir);
    const retainedSet = new Set([
      currentTarget,
      ...(previousCurrentTarget ? [previousCurrentTarget] : []),
    ]);
    for (const entry of readdirSync(generationsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(generationsDir, entry.name);
      if (!retainedSet.has(realpathSync(path))) rmSync(path, { recursive: true, force: true });
    }
  } finally {
    rmSync(pointerPath, { force: true });
    if (!generationMoved) rmSync(stagingDir, { recursive: true, force: true });
    if (generationMoved && !pointerPublished && !existsSync(outputDir)) {
      // Legacy migration can be interrupted only by a catchable test fault.
      // Real process death leaves both complete directories for the next run.
      if (existsSync(legacyDir)) {
        renameSync(legacyDir, outputDir);
        syncFileOrDirectory(parent);
      }
    }
  }
}

function stageAndPublishAppBundle(
  projectDir: string,
  outputDir: string,
  options: Omit<CreateAppBundleOptions, 'outputDir' | 'overwrite'>,
): CreateAppBundleResult {
  const parent = dirname(outputDir);
  mkdirSync(parent, { recursive: true });
  prepareAppBundlePublication(outputDir);
  const stagingDir = join(
    parent,
    `.${basename(outputDir)}.sync-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(stagingDir, { recursive: true });
  try {
    const result = buildAppBundleGeneration(projectDir, stagingDir, outputDir, options);
    publishAppBundleGeneration(outputDir, stagingDir, options.publicationFaultInjector);
    return result;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function createAppBundle(
  projectDir: string,
  options: CreateAppBundleOptions = {},
): CreateAppBundleResult {
  const outputDir = resolveAppBundleOutputDir(projectDir, options.outputDir);
  if (existsSync(outputDir) && !options.overwrite && readdirSync(outputDir).length > 0) {
    throw new Error(
      `Output directory already exists and is not empty: ${outputDir}. Choose a different --output path or empty it first.`,
    );
  }
  return stageAndPublishAppBundle(projectDir, outputDir, options);
}

export function syncAppBundle(
  projectDir: string,
  outputDir: string,
  options: Omit<CreateAppBundleOptions, 'outputDir' | 'overwrite'> = {},
): CreateAppBundleResult {
  return stageAndPublishAppBundle(projectDir, outputDir, options);
}
