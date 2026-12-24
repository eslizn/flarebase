import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildSync } from 'esbuild';
import { materializeConfig, type FlareBaseConfig, type PluginInstance } from '@flarebase/shared';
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
  configureManagedDoWrangler,
  hasAnyManagedDoSelection,
  resolveManagedDoSelection,
} from './deploy-shared.js';
import {
  buildManagedScheduleManifest,
  type ManagedScheduleManifest,
} from './managed-schedules.js';

const FLAREBASE_CONFIG_FILES = ['flarebase.config.ts', 'flarebase.config.js'];
const FLAREBASE_TEST_CONFIG_FILES = ['flarebase.test.config.ts', 'flarebase.test.config.js'];
const DEFAULT_WORKER_ENTRY = '.flarebase/runtime/server/src/index.ts';
const BUNDLED_WORKER_ENTRY = '.flarebase/runtime/server/bundle/worker/index.js';

interface AppBundleOptions {
  injectedEnv?: Record<string, string>;
  /** Exact environment used only while evaluating config metadata. */
  configEvaluationEnv?: NodeJS.ProcessEnv;
  /** The verified published Wrangler migration prefix for this deployment. */
  tableStorageMigrationOrder?: readonly string[];
  /** Include built-in admin dashboard assets in the staged runtime (default: true). */
  includeAdminAssets?: boolean;
  /** In local development let the separate dev server own the business frontend. */
  includeFrontendAssets?: boolean;
  /** Test-only fault hook for coherent publication boundary coverage. */
  publicationFaultInjector?: (point: AppBundlePublicationPoint) => void;
}

type AppBundlePublicationPoint =
  | 'after-runtime-scaffold'
  | 'after-bundle-build'
  | 'after-generation-fsync'
  | 'before-current-pointer-rename'
  | 'after-previous-rename'
  | 'after-generation-rename';

export interface AppBundle {
  outputDir: string;
  frontend: { enabled: boolean } & Partial<FrontendConfigLike>;
  schedules: ManagedScheduleManifest;
  /** The exact filesystem registry scan used for bundling and schedule discovery. */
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

    return ['@eslizn/flarebase', 'flarebase', '@flarebase/cli', '@flarebase/shared'].some(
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

function stageProjectWranglerToml(projectDir: string, outputDir: string): void {
  const sourceWranglerPath = join(projectDir, 'wrangler.toml');
  if (!existsSync(sourceWranglerPath)) {
    ensureOutputWranglerToml(outputDir, deriveProjectSlug(projectDir));
    return;
  }

  const sourceWranglerToml = readFileSync(sourceWranglerPath, 'utf-8');
  assertNoProtectedWranglerRuntimeSelectors(sourceWranglerToml);
  const { normalized } = normalizeLegacyFlareBaseAssetsDirectory(sourceWranglerToml);
  const main = readWranglerMain(normalized);
  const outputWranglerPath = join(outputDir, 'wrangler.toml');
  if (!main || resolve(projectDir, main) === resolve(projectDir, DEFAULT_WORKER_ENTRY)) {
    writeFileSync(outputWranglerPath, normalized, 'utf-8');
    return;
  }

  bundleProjectWorker(projectDir, outputDir, main);
  writeFileSync(outputWranglerPath, setWranglerMain(normalized, BUNDLED_WORKER_ENTRY), 'utf-8');
}

function bundleConfigModule(projectDir: string, outputDir: string, configFile: string): void {
  const outputPath = getBundledConfigModulePath(outputDir);
  mkdirSync(dirname(outputPath), { recursive: true });
  buildBundleWithEsbuild(join(projectDir, configFile), outputPath, projectDir, {
    external: ['node:*', 'cloudflare:*'],
  });
}

function bundleConfigModules(
  projectDir: string,
  outputDir: string,
  configFile: string,
  testConfigFile: string | null,
): void {
  bundleConfigModule(projectDir, outputDir, configFile);
  if (!testConfigFile) return;

  const outputPath = getBundledTestConfigModulePath(outputDir);
  mkdirSync(dirname(outputPath), { recursive: true });
  buildBundleWithEsbuild(join(projectDir, testConfigFile), outputPath, projectDir, {
    external: ['node:*', 'cloudflare:*'],
  });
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
  mkdirSync(outputDir, { recursive: true });
  const functions = replaceBundledFunctionModules(projectDir, outputDir, plugins);
  writeBundledFunctionRegistry(outputDir, functions);
  pruneBundledFunctionModules(outputDir, functions);
  return functions;
}

function describeFrontend(frontend?: FrontendConfigLike): AppBundle['frontend'] {
  if (!frontend) return { enabled: false };
  return {
    enabled: true,
    directory: frontend.directory,
    ...(frontend.mountPath ? { mountPath: frontend.mountPath } : {}),
    ...(typeof frontend.spaFallback === 'boolean' ? { spaFallback: frontend.spaFallback } : {}),
    ...(frontend.headers ? { headers: frontend.headers } : {}),
  };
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
      else if (!info.isSymbolicLink()) {
        throw new Error(`App bundle contains an unsupported filesystem entry: ${path}`);
      }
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
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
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
    .filter((path) => existsSync(join(path, 'wrangler.toml')))
    .sort((left, right) => lstatSync(right).mtimeMs - lstatSync(left).mtimeMs)[0];
  if (!legacy) return;

  const recoveryPointer = join(
    parent,
    `.${outputName}.current-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  symlinkSync(
    process.platform === 'win32' ? resolve(legacy) : relative(parent, legacy),
    recoveryPointer,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  renameSync(recoveryPointer, outputDir);
  syncFileOrDirectory(parent);
}

function buildAppBundleGeneration(
  projectDir: string,
  outputDir: string,
  options: AppBundleOptions,
): Omit<AppBundle, 'outputDir'> {
  const configFile = resolveConfigFile(projectDir);
  if (!configFile) {
    throw new Error(`No FlareBase config file found in ${projectDir}. Expected one of: ${FLAREBASE_CONFIG_FILES.join(', ')}.`);
  }

  const config = materializeConfig(loadConfigSafe(configFile, projectDir, {
    ...(options.configEvaluationEnv ? { env: options.configEvaluationEnv } : {}),
  }) as FlareBaseConfig) as Record<string, unknown> & {
    frontend?: FrontendConfigLike;
    admin?: { extensions?: { directory: string; modules?: string[] } };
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
    frontend: config.frontend,
    frontendProjectDir: projectDir,
    adminExtensions: config.admin?.extensions,
    adminExtensionsProjectDir: projectDir,
    dependencyProjectDir: projectDir,
    configImportPath: '../bundle/config/flarebase.config.bundle.js',
    includeFrontendAssets: options.includeFrontendAssets,
    testConfigImportPath: hasTestConfigModule
      ? './bundle/config/flarebase.test.config.bundle.js'
      : './src/generated-config.ts',
    ...(options.includeAdminAssets !== undefined
      ? { includeAdminAssets: options.includeAdminAssets }
      : {}),
  });
  options.publicationFaultInjector?.('after-runtime-scaffold');
  if (options.injectedEnv && Object.keys(options.injectedEnv).length > 0) {
    writeRuntimeConfigShim(outputDir, options.injectedEnv, {
      importPath: '../bundle/config/flarebase.config.bundle.js',
      includeFrontendAssets: options.includeFrontendAssets,
    });
  }

  bundleConfigModules(projectDir, outputDir, configFile, testConfigFile);
  const functions = syncAppBundleFunctions(projectDir, outputDir, config.plugins);
  stageProjectWranglerToml(projectDir, outputDir);
  const managedDoSelection = resolveManagedDoSelection(config as FlareBaseConfig);
  if (hasAnyManagedDoSelection(managedDoSelection) || options.tableStorageMigrationOrder?.length) {
    configureManagedDoWrangler(
      join(outputDir, 'wrangler.toml'),
      managedDoSelection,
      options.tableStorageMigrationOrder,
    );
  }

  return {
    frontend: describeFrontend(options.includeFrontendAssets === false ? undefined : config.frontend),
    schedules: buildManagedScheduleManifest(functions, config),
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
  const generationDir = join(generationsDir, `${process.pid}-${randomBytes(8).toString('hex')}`);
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

    symlinkSync(
      process.platform === 'win32' ? resolve(generationDir) : relative(parent, generationDir),
      pointerPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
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

export function syncAppBundle(
  projectDir: string,
  outputPath: string,
  options: AppBundleOptions = {},
): AppBundle {
  const outputDir = resolve(projectDir, outputPath);
  const parent = dirname(outputDir);
  mkdirSync(parent, { recursive: true });
  prepareAppBundlePublication(outputDir);
  const stagingDir = join(
    parent,
    `.${basename(outputDir)}.sync-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(stagingDir, { recursive: true });
  try {
    const result = buildAppBundleGeneration(projectDir, stagingDir, options);
    options.publicationFaultInjector?.('after-bundle-build');
    publishAppBundleGeneration(outputDir, stagingDir, options.publicationFaultInjector);
    return { outputDir, ...result };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}
