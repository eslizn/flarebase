import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const moduleDir = dirname(fileURLToPath(import.meta.url));
const wranglerVersion = (require('../../package.json') as { peerDependencies: { wrangler: string } })
  .peerDependencies.wrangler;
const WRANGLER_INSTALL_HINT = `Install Wrangler in the project with npm install --save-dev wrangler@${wranglerVersion}.`;

interface WranglerPackageJson {
  bin?: string | Record<string, string>;
  version?: string;
}

export interface PreparedWranglerDevTool {
  command: string;
  argsPrefix: string[];
  runtimeDir: string;
}

const FLAREBASE_DEV_PROXY_ASSET = resolve(
  moduleDir,
  '..',
  'templates',
  'flarebase-dev-proxy-worker.js',
);
const FLAREBASE_DEV_RUNTIME_MARKER = '.flarebase-dev-runtime.json';

function normalizeWranglerArgs(args: string[]): string[] {
  return args[0] === 'wrangler' ? args.slice(1) : args;
}

function findWranglerPackageJsonFrom(baseDir: string): string | null {
  let cursor = resolve(baseDir);

  while (true) {
    const direct = join(cursor, 'node_modules', 'wrangler', 'package.json');
    if (existsSync(direct)) {
      return direct;
    }

    const pnpmDir = join(cursor, 'node_modules', '.pnpm');
    if (existsSync(pnpmDir)) {
      const candidate = readdirSync(pnpmDir)
        .filter((entry) => entry.startsWith('wrangler@'))
        .map((entry) => join(pnpmDir, entry, 'node_modules', 'wrangler', 'package.json'))
        .find((entry) => existsSync(entry));
      if (candidate) {
        return candidate;
      }
    }

    const parent = dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    cursor = parent;
  }
}

function resolveWranglerPackageJson(baseDir = process.cwd()): string | null {
  return findWranglerPackageJsonFrom(baseDir)
    ?? (() => {
      try {
        return require.resolve('wrangler/package.json');
      } catch {
        return findWranglerPackageJsonFrom(moduleDir);
      }
    })();
}

/** Read the same declarative config the local Wrangler process would use. */
export function readLocalWranglerConfig(configPath: string) {
  const packageJsonPath = resolveWranglerPackageJson(dirname(configPath));
  if (!packageJsonPath) {
    throw new Error(`Could not locate Wrangler for local config validation. ${WRANGLER_INSTALL_HINT}`);
  }
  const { experimental_readRawConfig } = require(dirname(packageJsonPath)) as typeof import('wrangler');
  return experimental_readRawConfig(
    { config: configPath },
    { useRedirectIfAvailable: true },
  );
}

function wranglerBinRelativePath(packageJson: WranglerPackageJson): string {
  const relBin = typeof packageJson.bin === 'string'
    ? packageJson.bin
    : packageJson.bin?.wrangler ?? packageJson.bin?.wrangler2;
  if (!relBin) throw new Error('Could not resolve Wrangler bin entry.');
  return relBin;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function assertPathInside(root: string, path: string, label: string): void {
  const rel = relative(root, path);
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    return;
  }
  throw new Error(`${label} escapes the Wrangler package root.`);
}

function validatePreparedRuntime(
  runtimeDir: string,
  fingerprint: string,
  proxyAssetHash: string,
  relBin: string,
  dependencyRoot: string,
): boolean {
  try {
    const marker = JSON.parse(
      readFileSync(join(runtimeDir, FLAREBASE_DEV_RUNTIME_MARKER), 'utf8'),
    ) as { dependencyRoot?: string; fingerprint?: string };
    return (
      marker.fingerprint === fingerprint
      && marker.dependencyRoot === dependencyRoot
      && existsSync(join(runtimeDir, relBin))
      && realpathSync(join(runtimeDir, 'node_modules')) === dependencyRoot
      && sha256File(join(runtimeDir, 'wrangler-dist', 'ProxyWorker.js')) === proxyAssetHash
    );
  } catch {
    return false;
  }
}

export function prepareWranglerDevTool(
  baseDir = process.cwd(),
  cacheRoot = join(baseDir, '.flarebase', 'dev', 'wrangler-runtime'),
  sidecarPort?: number,
): PreparedWranglerDevTool {
  const packageJsonPath = resolveWranglerPackageJson(baseDir);
  if (!packageJsonPath) {
    throw new Error(
      `Could not locate Wrangler for FlareBase development. ${WRANGLER_INSTALL_HINT}`,
    );
  }
  if (!existsSync(FLAREBASE_DEV_PROXY_ASSET)) {
    throw new Error(`FlareBase development proxy asset is missing: ${FLAREBASE_DEV_PROXY_ASSET}`);
  }

  const sourcePackageDir = realpathSync(dirname(packageJsonPath));
  const dependencyRoot = realpathSync(dirname(sourcePackageDir));
  const packageJson = JSON.parse(
    readFileSync(join(sourcePackageDir, 'package.json'), 'utf8'),
  ) as WranglerPackageJson;
  const version = packageJson.version ?? 'unknown';
  if (!/^4\./.test(version)) {
    throw new Error(
      `FlareBase development proxy supports Wrangler 4.x; found ${version}.`,
    );
  }

  const relBin = wranglerBinRelativePath(packageJson);
  const sourceBin = resolve(sourcePackageDir, relBin);
  const sourceCli = join(sourcePackageDir, 'wrangler-dist', 'cli.js');
  const sourceInspectorProxy = join(
    sourcePackageDir,
    'wrangler-dist',
    'InspectorProxyWorker.js',
  );
  const sourceProxy = join(sourcePackageDir, 'wrangler-dist', 'ProxyWorker.js');
  for (const [path, label] of [
    [sourceBin, 'Wrangler bin'],
    [sourceCli, 'Wrangler CLI'],
    [sourceInspectorProxy, 'Wrangler inspector proxy'],
    [sourceProxy, 'Wrangler proxy'],
  ] as const) {
    assertPathInside(sourcePackageDir, path, label);
    if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
  }

  let proxySource = readFileSync(FLAREBASE_DEV_PROXY_ASSET, 'utf8');
  if (sidecarPort !== undefined) {
    if (!Number.isInteger(sidecarPort) || sidecarPort < 1 || sidecarPort > 65535) {
      throw new Error('Invalid development sidecar port.');
    }
    const marker = 'const LOCAL_DEV_SIDECAR_PORT = null;';
    if (proxySource.split(marker).length !== 2) {
      throw new Error('FlareBase development proxy is missing its sidecar configuration marker.');
    }
    proxySource = proxySource.replace(marker, `const LOCAL_DEV_SIDECAR_PORT = ${sidecarPort};`);
  }
  // Keep sidecarPort in proxyAssetHash/fingerprint so concurrent dev instances get isolated ProxyWorker.js copies.
  const proxyAssetHash = createHash('sha256').update(proxySource).digest('hex');
  const fingerprint = createHash('sha256')
    .update(version)
    .update(sha256File(sourceBin))
    .update(sha256File(sourceCli))
    .update(sha256File(sourceInspectorProxy))
    .update(sha256File(sourceProxy))
    .update(proxyAssetHash)
    .update(dependencyRoot)
    .digest('hex');
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/g, '_');
  const runtimeDir = join(cacheRoot, `${safeVersion}-${fingerprint.slice(0, 16)}`);

  if (!existsSync(runtimeDir)) {
    mkdirSync(cacheRoot, { recursive: true });
    const tempDir = mkdtempSync(join(cacheRoot, '.prepare-'));
    // Strict copying requires a destination that does not already exist.
    const stagedRuntimeDir = join(tempDir, 'runtime');
    try {
      cpSync(sourcePackageDir, stagedRuntimeDir, {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      chmodSync(stagedRuntimeDir, 0o700);
      writeFileSync(join(stagedRuntimeDir, 'wrangler-dist', 'ProxyWorker.js'), proxySource);
      rmSync(join(stagedRuntimeDir, 'node_modules'), { recursive: true, force: true });
      symlinkSync(
        process.platform === 'win32' ? resolve(dependencyRoot) : dependencyRoot,
        join(stagedRuntimeDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      writeFileSync(
        join(stagedRuntimeDir, FLAREBASE_DEV_RUNTIME_MARKER),
        `${JSON.stringify({ dependencyRoot, fingerprint, version })}\n`,
        { mode: 0o600 },
      );
      try {
        renameSync(stagedRuntimeDir, runtimeDir);
      } catch (error) {
        if (!existsSync(runtimeDir)) throw error;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  if (!validatePreparedRuntime(
    runtimeDir,
    fingerprint,
    proxyAssetHash,
    relBin,
    dependencyRoot,
  )) {
    throw new Error(
      `FlareBase development Wrangler runtime failed integrity validation: ${runtimeDir}`,
    );
  }

  return {
    command: process.execPath,
    argsPrefix: [join(runtimeDir, relBin)],
    runtimeDir,
  };
}

export function resolveWranglerBinPath(baseDir = process.cwd()): string {
  const packageJsonPath = resolveWranglerPackageJson(baseDir);
  if (!packageJsonPath) {
    throw new Error(`Could not locate wrangler/package.json in this project. ${WRANGLER_INSTALL_HINT}`);
  }
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as WranglerPackageJson;
  return resolve(dirname(packageJsonPath), wranglerBinRelativePath(packageJson));
}

export function resolveWranglerTool(
  baseDir = process.cwd(),
): { command: string; argsPrefix: string[] } {
  const packageJsonPath = resolveWranglerPackageJson(baseDir);
  if (!packageJsonPath) {
    return {
      command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
      argsPrefix: ['wrangler'],
    };
  }

  return {
    command: process.execPath,
    argsPrefix: [resolveWranglerBinPath(baseDir)],
  };
}

function resolveWranglerBin(): string {
  return resolveWranglerBinPath(process.cwd());
}

export function wranglerCommand(): string {
  return process.execPath;
}

export function wranglerArgs(args: string[]): string[] {
  return [resolveWranglerBin(), ...normalizeWranglerArgs(args)];
}

export function wranglerHint(args: string[]): string {
  return `${wranglerCommand()} ${wranglerArgs(args).join(' ')}`;
}
