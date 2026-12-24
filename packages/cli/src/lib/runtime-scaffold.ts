import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  unlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeFrontendMountPath, type FrontendConfigLike } from './frontend-config.js';
import {
  buildManagedR2BucketName,
  buildManagedWorkerName,
} from './managed-resource-names.js';
import { deriveProjectSlug, INTERNAL_D1_BINDINGS } from './project-runtime.js';
import { prepareWranglerDevTool, resolveWranglerTool } from './wrangler.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(__dirname, '../../../..');
const CLI_PACKAGE_MANIFEST_SOURCE = resolve(__dirname, '../../package.json');
const CLI_PACKAGE_REQUIRE = createRequire(CLI_PACKAGE_MANIFEST_SOURCE);
const CLI_NODE_MODULES_SOURCE = resolve(__dirname, '../../node_modules');
const WORKSPACE_NODE_MODULES_SOURCE = resolve(WORKSPACE_ROOT, 'node_modules');
const SERVER_NODE_MODULES_SOURCE = resolve(__dirname, '../../../server/node_modules');
const MONOREPO_SERVER_PACKAGE_MANIFEST_SOURCE = resolve(__dirname, '../../../server/package.json');
const MONOREPO_SHARED_SOURCE = resolve(__dirname, '../../../shared');
const FLAREBASE_ASSETS_DIRNAME = 'app-assets';
export { deriveProjectSlug, INTERNAL_D1_BINDINGS } from './project-runtime.js';


interface RuntimePackageSelection {
  packageName: string;
  packageDir: string;
  manifestPath: string;
}

interface AdminExtensionsConfigLike {
  directory: string;
  modules?: string[];
}

interface RuntimeScaffoldOptions {
  frontend?: FrontendConfigLike | null;
  frontendProjectDir?: string;
  adminExtensions?: AdminExtensionsConfigLike | null;
  adminExtensionsProjectDir?: string;
  dependencyProjectDir?: string;
  configImportPath?: string;
  testConfigImportPath?: string;
  includeAdminAssets?: boolean;
  includeFrontendAssets?: boolean;
}

export function getRuntimeRoot(projectDir: string): string {
  return join(projectDir, '.flarebase', 'runtime', 'server');
}

export function getRuntimeServerSrcDir(projectDir: string): string {
  return join(getRuntimeRoot(projectDir), 'src');
}

export function getRuntimeAdminBuildDir(projectDir: string): string {
  return join(getRuntimeRoot(projectDir), 'admin-build');
}

export function getRuntimeAssetsDir(projectDir: string): string {
  return join(getRuntimeRoot(projectDir), FLAREBASE_ASSETS_DIRNAME);
}

export function ensureRuntimeScaffold(projectDir: string, options: RuntimeScaffoldOptions = {}): void {
  const runtimeRoot = getRuntimeRoot(projectDir);
  const dependencyProjectDir = options.dependencyProjectDir ?? projectDir;
  const includeAdminAssets = options.includeAdminAssets !== false;
  const serverPackage = resolveServerRuntimePackage(dependencyProjectDir);
  const sources = readRuntimeSources(serverPackage.manifestPath, includeAdminAssets);
  mkdirSync(runtimeRoot, { recursive: true });

  copyRuntimeDir(sources.sourceDir, getRuntimeServerSrcDir(projectDir));
  const adminBuildDir = getRuntimeAdminBuildDir(projectDir);
  if (includeAdminAssets) {
    copyRuntimeDir(sources.dashboardDir, adminBuildDir);
    normalizeAdminBuildBase(adminBuildDir);
  }
  prepareRuntimeAssets(
    projectDir,
    options.frontendProjectDir ?? projectDir,
    includeAdminAssets ? adminBuildDir : null,
    options.includeFrontendAssets === false ? undefined : options.frontend ?? undefined,
    includeAdminAssets ? options.adminExtensions ?? undefined : undefined,
    options.adminExtensionsProjectDir ?? projectDir,
  );
  ensureRuntimeNodeModules(
    dependencyProjectDir,
    runtimeRoot,
    serverPackage,
  );
  ensureProjectSharedPackageLink(
    projectDir,
    dependencyProjectDir,
  );
  writeRuntimeConfigShim(projectDir, undefined, {
    importPath: options.configImportPath,
    includeFrontendAssets: options.includeFrontendAssets,
  });
  writeRuntimeTestConfigShim(projectDir, { importPath: options.testConfigImportPath });
}

export interface DefaultWranglerTomlOptions {
  /** Include the default R2 STORAGE binding block. Default: true. */
  includeStorage?: boolean;
  /** Use the product name when scaffolding an apps/api child. */
  projectName?: string;
}

export function ensureLocalWranglerToml(
  projectDir: string,
  options?: DefaultWranglerTomlOptions,
): string {
  const wranglerPath = join(projectDir, 'wrangler.toml');
  if (existsSync(wranglerPath)) return wranglerPath;

  writeFileSync(
    wranglerPath,
    buildDefaultWranglerToml(undefined, options?.projectName ?? deriveProjectSlug(projectDir), options),
    'utf-8',
  );
  return wranglerPath;
}

export function buildDefaultWranglerToml(
  accountId?: string,
  projectName = 'flarebase',
  options?: DefaultWranglerTomlOptions,
): string {
  const workerName = buildManagedWorkerName(projectName);
  const accountLine = accountId ? `account_id = "${accountId}"\n` : '';
  const includeStorage = options?.includeStorage ?? true;
  const storageBlock = includeStorage
    ? `[[r2_buckets]]
binding = "STORAGE"
bucket_name = "${buildManagedR2BucketName(workerName)}"

`
    : '';
  const internalD1Blocks = INTERNAL_D1_BINDINGS.map(
    ({ binding }) => `[[d1_databases]]
binding = "${binding}"
database_name = "${workerName}"
database_id = "local"
`,
  ).join('\n');

  return `# Auto-generated by flarebase
name = "${workerName}"
${accountLine}main = ".flarebase/runtime/server/src/index.ts"
compatibility_date = "2025-02-10"
compatibility_flags = ["nodejs_compat"]

# Durable Objects (AUTH, DATABASE_LIVE, ROOMS, LOGS, TABLE_STORAGE, ACTORS)
# are provisioned on demand from flarebase.config.ts during dev and deploy.

${storageBlock}[[kv_namespaces]]
binding = "KV"
id = "local"

${internalD1Blocks}

[assets]
directory = ".flarebase/runtime/server/app-assets"
binding = "ASSETS"
run_worker_first = true
`;
}

export function resolveWranglerCommand(): { command: string; argsPrefix: string[] } {
  return resolveWranglerTool(process.cwd());
}

export { prepareWranglerDevTool };

function copyRuntimeDir(source: string, target: string): void {
  if (!existsSync(source)) {
    throw new Error(`Runtime scaffold source is missing: ${source}`);
  }
  assertCopyTreeHasNoSymbolicLinks(source);
  mkdirSync(target, { recursive: true });
  cpSync(source, target, {
    recursive: true,
    force: true,
    dereference: false,
    filter: (sourcePath) => basename(sourcePath) !== '_functions-registry.ts',
  });
}

function assertCopyTreeHasNoSymbolicLinks(source: string): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to bundle symbolic link from runtime or frontend assets: ${source}`);
  }
  if (!stat.isDirectory()) return;

  for (const entry of readdirSync(source)) {
    assertCopyTreeHasNoSymbolicLinks(join(source, entry));
  }
}

function readRuntimeSources(
  manifestPath: string,
  requireDashboard = true,
): { sourceDir: string; dashboardDir: string } {
  const { flarebaseRuntime } = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
    flarebaseRuntime?: { source: string; dashboard?: string };
  };
  const packageRoot = dirname(manifestPath);
  const sourceDir = resolve(packageRoot, flarebaseRuntime?.source ?? 'src');
  let dashboardDir = resolve(packageRoot, flarebaseRuntime?.dashboard ?? 'admin-build');
  if (requireDashboard && !flarebaseRuntime?.dashboard && manifestPath === MONOREPO_SERVER_PACKAGE_MANIFEST_SOURCE) {
    const dashboardManifest = CLI_PACKAGE_REQUIRE.resolve('@flarebase/dashboard/package.json');
    const { flarebaseAssets } = JSON.parse(readFileSync(dashboardManifest, 'utf-8')) as { flarebaseAssets: string };
    dashboardDir = resolve(dirname(dashboardManifest), flarebaseAssets);
  }
  const required = requireDashboard
    ? [join(sourceDir, 'index.ts'), join(dashboardDir, 'index.html')]
    : [join(sourceDir, 'index.ts')];
  for (const file of required) {
    if (!existsSync(file)) throw new Error(`Runtime asset is missing: ${file} (from ${manifestPath})`);
  }
  return { sourceDir, dashboardDir };
}

function prepareRuntimeAssets(
  projectDir: string,
  sourceProjectDir: string,
  adminBuildDir: string | null,
  frontend: FrontendConfigLike | undefined,
  adminExtensions: AdminExtensionsConfigLike | undefined,
  adminExtensionsProjectDir: string,
): void {
  const assetsDir = getRuntimeAssetsDir(projectDir);
  rmSync(assetsDir, { recursive: true, force: true });
  mkdirSync(assetsDir, { recursive: true });

  if (adminBuildDir) {
    copyRuntimeDir(adminBuildDir, join(assetsDir, 'admin'));
    if (adminExtensions?.directory) {
      copyAdminExtensionsBuild(adminExtensionsProjectDir, assetsDir, adminExtensions);
    }
  }
  copyFrontendBuild(sourceProjectDir, assetsDir, frontend);
}

function copyAdminExtensionsBuild(
  projectDir: string,
  assetsDir: string,
  adminExtensions: AdminExtensionsConfigLike,
): void {
  const source = resolve(projectDir, adminExtensions.directory);
  if (!existsSync(source)) {
    throw new Error(`Admin extensions directory is missing: ${source}`);
  }
  if (!statSync(source).isDirectory()) {
    throw new Error(`Admin extensions path is not a directory: ${source}`);
  }
  const resolvedProjectDir = realpathSync(projectDir);
  const resolvedSource = realpathSync(source);
  if (resolvedSource !== resolvedProjectDir && !resolvedSource.startsWith(resolvedProjectDir + sep)) {
    throw new Error(`Admin extensions directory '${adminExtensions.directory}' escapes the project directory.`);
  }
  for (const mod of adminExtensions.modules ?? []) {
    const candidate = resolve(source, mod);
    if (candidate !== source && !candidate.startsWith(source + sep)) {
      throw new Error(`Admin extension module '${mod}' escapes admin extensions directory '${adminExtensions.directory}'.`);
    }
    if (!existsSync(candidate)) {
      throw new Error(`Admin extension module is missing: ${candidate}`);
    }
    const resolvedCandidate = realpathSync(candidate);
    if (resolvedCandidate !== resolvedSource && !resolvedCandidate.startsWith(resolvedSource + sep)) {
      throw new Error(`Admin extension module '${mod}' escapes admin extensions directory '${adminExtensions.directory}'.`);
    }
    if (!statSync(resolvedCandidate).isFile()) {
      throw new Error(`Admin extension module is not a regular file: ${candidate}`);
    }
  }
  const target = join(assetsDir, 'admin', 'extensions');
  mkdirSync(target, { recursive: true });
  copyRuntimeDir(source, target);
}

function copyFrontendBuild(
  projectDir: string,
  assetsDir: string,
  frontend: FrontendConfigLike | undefined,
): void {
  if (!frontend?.directory) return;

  const source = resolve(projectDir, frontend.directory);
  if (!existsSync(source)) {
    throw new Error(`Frontend build directory is missing: ${source}`);
  }

  const mountPath = normalizeFrontendMountPath(frontend.mountPath);
  if (mountPath === '/') {
    const conflicts = readdirSync(source).filter((entry) => entry === 'admin');
    if (conflicts.length > 0) {
      throw new Error(
        `Frontend build directory '${frontend.directory}' contains reserved top-level entries: ${conflicts.join(', ')}.`,
      );
    }
  }

  const resolvedAssetsDir = resolve(assetsDir);
  const target = mountPath === '/' ? resolvedAssetsDir : resolve(resolvedAssetsDir, mountPath.slice(1));
  const reservedAdminDir = join(resolvedAssetsDir, 'admin');
  if (
    (target !== resolvedAssetsDir && !target.startsWith(resolvedAssetsDir + sep))
    || target === reservedAdminDir
    || target.startsWith(reservedAdminDir + sep)
  ) {
    throw new Error(`Invalid frontend.mountPath '${mountPath}': escapes app-assets or targets reserved '/admin'.`);
  }
  mkdirSync(target, { recursive: true });
  copyRuntimeDir(source, target);
}

function normalizeAdminBuildBase(adminBuildDir: string): void {
  const indexPath = join(adminBuildDir, 'index.html');
  if (!existsSync(indexPath)) return;

  const content = readFileSync(indexPath, 'utf-8');
  const normalized = content
    .replace(/href="\/favicon\.svg"/g, 'href="/admin/favicon.svg"')
    .replace(/href="\/_app\//g, 'href="/admin/_app/')
    .replace(/import\("\/_app\//g, 'import("/admin/_app/')
    .replace(/base:\s*""/g, 'base: "/admin"');

  if (normalized !== content) {
    writeFileSync(indexPath, normalized, 'utf-8');
  }
}

function ensureRuntimeNodeModules(
  projectDir: string,
  runtimeRoot: string,
  serverPackage: RuntimePackageSelection,
): void {
  const candidates = getRuntimeNodeModulesCandidates(projectDir);
  const source = resolveRuntimeNodeModulesSourceFromCandidates(candidates);
  const target = join(runtimeRoot, 'node_modules');
  const selectedPackages = resolveRuntimeDependencySelection(projectDir, serverPackage);
  if (selectedPackages.length > 0) {
    linkRuntimePackageSelections(target, selectedPackages);
    return;
  }
  if (!source) return;

  const currentLink = readExistingSymlinkTarget(target);
  if (currentLink === source) return;
  if (currentLink !== null || existsSync(target)) {
    rmSync(target, { recursive: true, force: true });
  }

  symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
}

function linkRuntimePackageSelections(
  targetRoot: string,
  selectedPackages: RuntimePackageSelection[],
): void {
  rmSync(targetRoot, { recursive: true, force: true });
  mkdirSync(targetRoot, { recursive: true });

  for (const selection of selectedPackages) {
    const target = join(targetRoot, ...selection.packageName.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(
      realpathSync(selection.packageDir),
      target,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }
}

export function ensureProjectSharedPackageLink(
  projectDir: string,
  sourceProjectDir = projectDir,
): void {
  const source = resolveSharedPackageSource(sourceProjectDir);
  if (!source) return;

  for (const root of resolveSharedPackageLinkRoots(projectDir)) {
    ensureSharedPackageLinkAtRoot(root, source);
  }
}

export function resolveRuntimeNodeModulesSourceFromCandidates(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function resolveSharedPackageSource(projectDir: string): string | null {
  return resolveSharedPackageSourceFromCandidates(getSharedPackageSourceCandidates(projectDir));
}

export function resolveSharedPackageSourceFromCandidates(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'src', 'index.ts'))) {
      return candidate;
    }
  }

  return null;
}

function getRuntimeNodeModulesCandidates(projectDir: string): string[] {
  return dedupeCandidates([
    SERVER_NODE_MODULES_SOURCE,
    CLI_NODE_MODULES_SOURCE,
    WORKSPACE_NODE_MODULES_SOURCE,
    join(projectDir, 'node_modules'),
  ]);
}

function resolvePackageDirectoryPath(packageName: string, candidateRoots: string[]): string | null {
  const topLevelEntry = resolveTopLevelPackageEntry(packageName, candidateRoots);
  if (topLevelEntry) {
    return topLevelEntry;
  }

  const packageSegments = packageName.split('/');
  for (const candidateRoot of dedupeCandidates(candidateRoots)) {
    const pnpmDir = join(candidateRoot, '.pnpm');
    if (!existsSync(pnpmDir)) continue;

    for (const entry of readdirSync(pnpmDir)) {
      const candidatePath = join(pnpmDir, entry, 'node_modules', ...packageSegments);
      if (existsSync(candidatePath)) {
        return candidatePath;
      }
    }
  }

  return null;
}

function resolveTopLevelPackageEntry(packageName: string, candidateRoots: string[]): string | null {
  const packagePath = packageName.split('/');
  for (const candidateRoot of candidateRoots) {
    const candidatePath = join(candidateRoot, ...packagePath);
    if (existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  return null;
}

function normalizeCrossPlatformPath(pathValue: string): string {
  let normalized = pathValue.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (/^[A-Z]:($|\/)/.test(normalized)) {
    normalized = `${normalized[0].toLowerCase()}${normalized.slice(1)}`;
  }
  return normalized;
}

function buildDirectoryLinkTarget(linkPath: string, destinationPath: string, platform = process.platform): string {
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(destinationPath)) {
      return destinationPath.replace(/\//g, '\\');
    }
    return resolve(destinationPath);
  }

  const sourceDir = normalizeCrossPlatformPath(dirname(linkPath));
  const targetPath = normalizeCrossPlatformPath(destinationPath);
  return posix.relative(sourceDir, targetPath) || '.';
}

export const __runtimeScaffoldTestUtils = {
  readRuntimeSources,
  assertCopyTreeHasNoSymbolicLinks,
  buildDirectoryLinkTarget,
  copyAdminExtensionsBuild,
  copyRuntimeDir,
  resolvePackageSelectionFromManifestCandidates,
  resolvePackageDirectoryPath,
  resolveRuntimePackageSelections,
  resolveRuntimePackageSelectionsFromInitialSelections,
};

function getSharedPackageSourceCandidates(projectDir: string): string[] {
  return dedupeCandidates([
    join(projectDir, 'node_modules', '@flarebase', 'shared'),
    resolve(CLI_NODE_MODULES_SOURCE, '@flarebase/shared'),
    resolve(WORKSPACE_NODE_MODULES_SOURCE, '@flarebase/shared'),
    resolve(SERVER_NODE_MODULES_SOURCE, '@flarebase/shared'),
    MONOREPO_SHARED_SOURCE,
  ]);
}

function resolveRuntimeDependencySelection(
  projectDir: string,
  serverSelection: RuntimePackageSelection,
): RuntimePackageSelection[] {
  const candidateRoots = getRuntimeNodeModulesCandidates(projectDir);
  const serverDependencies = readPackageDependencyGroups(serverSelection.manifestPath);
  const serverRequire = createRequire(serverSelection.manifestPath);

  const initialSelections: RuntimePackageSelection[] = [];
  for (const packageName of dedupeCandidates(serverDependencies.required)) {
    const selection = resolveRuntimePackageSelection(
      packageName,
      candidateRoots,
      serverRequire,
    );
    if (!selection) {
      throw new Error(
        `Runtime dependency '${packageName}' required by @flarebase/server could not be resolved.`,
      );
    }
    initialSelections.push(selection);
  }
  for (const packageName of dedupeCandidates(serverDependencies.optional)) {
    const selection = resolveRuntimePackageSelection(
      packageName,
      candidateRoots,
      serverRequire,
    );
    if (selection) {
      initialSelections.push(selection);
    }
  }

  return resolveRuntimePackageSelectionsFromInitialSelections(initialSelections, candidateRoots);
}

function resolveServerRuntimePackage(projectDir: string): RuntimePackageSelection {
  const server = resolveRuntimePackageSelection(
    '@flarebase/server',
    getRuntimeNodeModulesCandidates(projectDir),
    CLI_PACKAGE_REQUIRE,
  ) ?? resolvePackageSelectionFromManifestCandidates(
    '@flarebase/server',
    [MONOREPO_SERVER_PACKAGE_MANIFEST_SOURCE],
  );
  if (!server) throw new Error('Cannot resolve @flarebase/server from the FlareBase tooling package.');
  return server;
}

function resolveRuntimePackageSelections(
  initialPackages: string[],
  candidateRoots: string[],
): RuntimePackageSelection[] {
  const initialSelections: RuntimePackageSelection[] = [];

  for (const packageName of dedupeCandidates(initialPackages)) {
    const selection = resolveRuntimePackageSelection(packageName, candidateRoots);
    if (!selection) {
      continue;
    }

    initialSelections.push(selection);
  }

  return resolveRuntimePackageSelectionsFromInitialSelections(initialSelections, candidateRoots);
}

function resolveRuntimePackageSelectionsFromInitialSelections(
  initialSelections: RuntimePackageSelection[],
  candidateRoots: string[],
): RuntimePackageSelection[] {
  const selections = new Map<string, RuntimePackageSelection>();
  const visitedManifestPaths = new Set<string>();
  const queue: RuntimePackageSelection[] = [];

  for (const selection of initialSelections) {
    if (selections.has(selection.packageName)) {
      continue;
    }
    selections.set(selection.packageName, selection);
    queue.push(selection);
  }

  while (queue.length > 0) {
    const selection = queue.shift();
    if (!selection || visitedManifestPaths.has(selection.manifestPath)) {
      continue;
    }

    visitedManifestPaths.add(selection.manifestPath);
    const packageRequire = createRequire(selection.manifestPath);

    for (const dependencyName of readPackageDependencyNames(selection.manifestPath)) {
      const dependencySelection = resolveRuntimePackageSelection(
        dependencyName,
        candidateRoots,
        packageRequire,
      );
      if (!dependencySelection) {
        continue;
      }

      queue.push(dependencySelection);
      if (!selections.has(dependencyName)) {
        selections.set(dependencyName, dependencySelection);
      }
    }
  }

  return Array.from(selections.values());
}

function resolvePackageSelectionFromManifestCandidates(
  packageName: string,
  manifestCandidates: string[],
): RuntimePackageSelection | null {
  for (const manifestCandidate of dedupeCandidates(manifestCandidates)) {
    if (!existsSync(manifestCandidate)) {
      continue;
    }

    try {
      const rawManifestPath = resolve(manifestCandidate);
      const resolvedManifestPath = realpathSync(manifestCandidate);
      const packageJson = JSON.parse(readFileSync(resolvedManifestPath, 'utf-8')) as { name?: string };
      if (packageJson.name !== packageName) {
        continue;
      }

      return {
        packageName,
        packageDir: dirname(rawManifestPath),
        manifestPath: resolvedManifestPath,
      };
    } catch {
      continue;
    }
  }

  return null;
}

function resolveRuntimePackageSelection(
  packageName: string,
  candidateRoots: string[],
  packageRequire?: NodeJS.Require,
): RuntimePackageSelection | null {
  const location = resolvePackageManifestLocation(packageName, candidateRoots, packageRequire);
  if (!location) {
    return null;
  }

  return {
    packageName,
    packageDir: location.packageDir,
    manifestPath: location.manifestPath,
  };
}

function resolvePackageManifestLocation(
  packageName: string,
  candidateRoots: string[],
  packageRequire?: NodeJS.Require,
): { packageDir: string; manifestPath: string } | null {
  if (packageRequire) {
    const requirePaths = packageRequire.resolve.paths(packageName) ?? [];
    for (const requirePath of requirePaths) {
      const rawManifestPath = join(requirePath, ...packageName.split('/'), 'package.json');
      if (!existsSync(rawManifestPath)) {
        continue;
      }

      try {
        const resolvedManifestPath = realpathSync(rawManifestPath);
        const packageJson = JSON.parse(readFileSync(resolvedManifestPath, 'utf-8')) as {
          name?: string;
        };
        if (packageJson.name === packageName) {
          return {
            packageDir: dirname(resolve(rawManifestPath)),
            manifestPath: resolvedManifestPath,
          };
        }
      } catch {
        // Keep walking the exact Node resolution roots before falling back.
      }
    }

    try {
      const rawManifestPath = packageRequire.resolve(`${packageName}/package.json`);
      if (existsSync(rawManifestPath)) {
        return {
          packageDir: dirname(resolve(rawManifestPath)),
          manifestPath: realpathSync(rawManifestPath),
        };
      }
    } catch {
      // Fall back to the candidate-root scan below so workspace shims and
      // fixture tests can still resolve packages outside the package graph.
    }
  }

  const packageDir = resolvePackageDirectoryPath(packageName, candidateRoots);
  if (!packageDir) {
    return null;
  }

  const rawManifestPath = join(packageDir, 'package.json');
  if (!existsSync(rawManifestPath)) {
    return null;
  }

  return {
    packageDir,
    manifestPath: realpathSync(rawManifestPath),
  };
}

function readPackageDependencyNames(packageJsonPath: string): string[] {
  const dependencies = readPackageDependencyGroups(packageJsonPath);
  return [...dependencies.required, ...dependencies.optional];
}

function readPackageDependencyGroups(
  packageJsonPath: string,
): { required: string[]; optional: string[] } {
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const optional = Object.keys(packageJson.optionalDependencies ?? {});
  const optionalSet = new Set(optional);
  return {
    required: Object.keys(packageJson.dependencies ?? {}).filter(
      (packageName) => !optionalSet.has(packageName),
    ),
    optional,
  };
}

function dedupeCandidates(candidates: string[]): string[] {
  return Array.from(new Set(candidates));
}

export function resolveSharedPackageLinkRoots(projectDir: string): string[] {
  const roots = new Set([projectDir]);
  const workspaceRoot = findWorkspaceRoot(projectDir);
  if (workspaceRoot) {
    roots.add(workspaceRoot);
  }
  return Array.from(roots);
}

function ensureSharedPackageLinkAtRoot(
  rootDir: string,
  source: string,
): void {
  const target = join(rootDir, 'node_modules', '@flarebase', 'shared');
  const markerPath = join(target, '.flarebase-shim');
  const normalizedSource = resolve(source);
  const normalizedTarget = resolve(target);

  if (existsSync(target)) {
    if (normalizedSource === normalizedTarget) {
      return;
    }
    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink()) {
        unlinkSync(target);
      } else if (!existsSync(markerPath)) {
        return;
      }
    } catch {
      return;
    }
  }

  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'package.json'), buildSharedShimPackageJson(), 'utf-8');
  writeFileSync(markerPath, 'flarebase-shared-shim\n', 'utf-8');
  ensureDirectorySymlink(join(source, 'src'), join(target, 'src'));
}

function findWorkspaceRoot(startDir: string): string | null {
  let currentDir = resolve(startDir);

  while (true) {
    if (existsSync(join(currentDir, 'pnpm-workspace.yaml')) || existsSync(join(currentDir, '.git'))) {
      return currentDir;
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}

function ensureDirectorySymlink(source: string, target: string): void {
  const normalizedSource = resolve(source);
  const currentLink = readExistingSymlinkTarget(target);
  if (currentLink === normalizedSource) return;
  if (currentLink !== null) {
    unlinkSync(target);
  } else if (existsSync(target)) {
    rmSync(target, { recursive: true, force: true });
  }

  try {
    symlinkSync(normalizedSource, target, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }

    const retryLink = readExistingSymlinkTarget(target);
    if (retryLink === normalizedSource) {
      return;
    }

    if (retryLink !== null) {
      unlinkSync(target);
    } else {
      rmSync(target, { recursive: true, force: true });
    }
    symlinkSync(normalizedSource, target, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

function readExistingSymlinkTarget(target: string): string | null {
  try {
    if (!lstatSync(target).isSymbolicLink()) {
      return null;
    }
    return resolve(dirname(target), readlinkSync(target));
  } catch {
    return null;
  }
}

function buildSharedShimPackageJson(): string {
  return `${JSON.stringify(
    {
      name: '@flarebase/shared',
      private: true,
      type: 'module',
      main: './src/index.ts',
      types: './src/index.ts',
      exports: {
        '.': {
          types: './src/index.ts',
          import: './src/index.ts',
          default: './src/index.ts',
          require: './src/index.ts',
        },
      },
    },
    null,
    2,
  )}\n`;
}

function buildRuntimeConfigShimContents(
  injectedEnv?: Record<string, string>,
  importPath = '../../../../flarebase.config.ts',
  includeFrontendAssets = true,
): string {
  const exportedConfig = includeFrontendAssets ? 'config' : '{ ...config as Record<string, unknown>, frontend: undefined }';
  const normalizedEnv = Object.fromEntries(
    Object.entries(injectedEnv ?? {}).filter(([, value]) => typeof value === 'string'),
  );

  if (Object.keys(normalizedEnv).length === 0) {
    return `// Auto-generated by flarebase CLI. Re-export the runtime config module with a static path so Wrangler can bundle it.
import config from '${importPath}';

export default ${exportedConfig};
`;
  }

  return `// Auto-generated by flarebase CLI. Inject local config env before evaluating the runtime config module.
const injectedEnv = ${JSON.stringify(normalizedEnv, null, 2)} as Record<string, string>;

if (typeof process !== 'undefined' && process?.env) {
  for (const [key, value] of Object.entries(injectedEnv)) {
    if (typeof value === 'string' && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

const mod = await import('${importPath}');
const config = (mod as { default?: unknown }).default ?? mod;

export default ${exportedConfig};
`;
}

export function writeRuntimeConfigShim(
  projectDir: string,
  injectedEnv?: Record<string, string>,
  options?: { importPath?: string; includeFrontendAssets?: boolean },
): void {
  const shimPath = join(getRuntimeServerSrcDir(projectDir), 'generated-config.ts');
  const containsInjectedEnv = injectedEnv !== undefined && Object.keys(injectedEnv).length > 0;
  writeFileSync(
    shimPath,
    buildRuntimeConfigShimContents(injectedEnv, options?.importPath, options?.includeFrontendAssets),
    {
      encoding: 'utf-8',
      ...(containsInjectedEnv ? { mode: 0o600 } : {}),
    },
  );
  // writeFile does not replace permissions on an existing shim, so explicitly
  // tighten a scaffold that was first created without embedded local values.
  if (containsInjectedEnv) chmodSync(shimPath, 0o600);
}

function writeRuntimeTestConfigShim(
  projectDir: string,
  options?: { importPath?: string },
): void {
  const shimPath = join(getRuntimeRoot(projectDir), 'flarebase.test.config.ts');
  const importPath = options?.importPath ?? (() => {
    const tsConfigPath = join(projectDir, 'flarebase.test.config.ts');
    const jsConfigPath = join(projectDir, 'flarebase.test.config.js');
    return existsSync(tsConfigPath)
      ? '../../../flarebase.test.config.ts'
      : existsSync(jsConfigPath)
        ? '../../../flarebase.test.config.js'
        : './src/generated-config.ts';
  })();

  writeFileSync(
    shimPath,
    `// Auto-generated by flarebase CLI. Keep the runtime test-config import resolvable in scaffolded dev environments.
// If the project does not define a dedicated test config, fall back to the generated runtime config shim.
import config from '${importPath}';

export default config;
`,
    'utf-8',
  );
}
