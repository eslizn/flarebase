import { assertSingleD1ProjectConfig } from '@flarebase/shared';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseWranglerResourceConfig, type WranglerResourceConfig } from './cloudflare-wrangler-resources.js';
import { buildManagedD1DatabaseName } from './managed-resource-names.js';

const GENERIC_PROJECT_DIR_NAMES = new Set(['flarebase', 'server', 'backend', 'api', 'worker']);

export interface LocalDevBinding {
  type: 'd1_database';
  name: string;
  binding: string;
  id: string;
}

export interface ProjectWranglerContext {
  path: string | null;
  dir: string;
  config: WranglerResourceConfig | null;
}

export const INTERNAL_D1_BINDINGS = [
  { name: 'primary', binding: 'DB' },
] as const;

export { assertSingleD1ProjectConfig };

export const FRAMEWORK_PACKAGE_NAMES = ['@eslizn/flarebase', 'flarebase'] as const;

export interface FrameworkPackageSpec {
  name: string;
  spec: string;
}

export function readFrameworkPackage(projectDir: string): FrameworkPackageSpec | undefined {
  const manifest = join(projectDir, 'package.json');
  if (!existsSync(manifest)) return undefined;
  const pkg = JSON.parse(readFileSync(manifest, 'utf-8')) as { dependencies?: Record<string, string> };
  const deps = pkg.dependencies;
  if (!deps) return undefined;
  for (const name of FRAMEWORK_PACKAGE_NAMES) {
    if (typeof deps[name] === 'string' && deps[name].length > 0) {
      return { name, spec: deps[name] };
    }
  }
  return undefined;
}

export function readFrameworkDependency(projectDir: string): string | undefined {
  return readFrameworkPackage(projectDir)?.spec;
}

export function deriveProjectSlug(projectDir: string): string {
  const normalizedProjectName = sanitizeNameSegment(resolve(projectDir).split(/[\\/]/).pop() ?? '');
  if (!normalizedProjectName) return 'flarebase';

  if (!GENERIC_PROJECT_DIR_NAMES.has(normalizedProjectName)) {
    return normalizedProjectName;
  }

  const normalizedParentName = sanitizeNameSegment(
    resolve(projectDir, '..').split(/[\\/]/).pop() ?? '',
  );
  if (normalizedParentName && normalizedParentName !== normalizedProjectName) {
    return `${normalizedParentName}-${normalizedProjectName}`;
  }

  return normalizedProjectName;
}

export function resolveProjectWranglerPath(projectDir: string): string | null {
  const normalizedProjectDir = resolve(projectDir);
  const directPath = join(normalizedProjectDir, 'wrangler.toml');
  if (existsSync(directPath)) return directPath;

  const monorepoServerPath = join(normalizedProjectDir, 'packages', 'server', 'wrangler.toml');
  if (existsSync(monorepoServerPath)) return monorepoServerPath;

  return null;
}

export function readProjectWranglerContext(projectDir: string): ProjectWranglerContext {
  const wranglerPath = resolveProjectWranglerPath(projectDir);
  if (!wranglerPath) {
    return {
      path: null,
      dir: resolve(projectDir),
      config: null,
    };
  }

  return {
    path: wranglerPath,
    dir: dirname(wranglerPath),
    config: parseWranglerResourceConfig(readFileSync(wranglerPath, 'utf-8')),
  };
}

export function resolveProjectWorkerName(
  projectDir: string,
  options?: { fallbackToProjectSlug?: boolean },
): string {
  const { config } = readProjectWranglerContext(projectDir);
  if (config?.workerName) return config.workerName;
  return options?.fallbackToProjectSlug ? deriveProjectSlug(projectDir) : '';
}

export function resolveProjectWorkerUrl(
  projectDir: string,
  options?: { fallbackToProjectSlug?: boolean },
): string {
  const workerName = resolveProjectWorkerName(projectDir, options);
  return workerName ? `https://${workerName}.workers.dev` : '';
}

export function resolveLocalDevBindings(config?: Record<string, unknown>): LocalDevBinding[] {
  assertSingleD1ProjectConfig(config);
  return INTERNAL_D1_BINDINGS.map(({ name, binding }) => ({
    type: 'd1_database',
    name,
    binding,
    id: 'local',
  }));
}

export function resolveManagedD1DatabaseName(projectDir: string, binding: string): string | null {
  const primary = INTERNAL_D1_BINDINGS[0];
  if (binding !== primary.binding) return null;
  const { config } = readProjectWranglerContext(projectDir);
  const configuredDatabase = config?.d1Databases.find((database) => database.binding === primary.binding);
  if (configuredDatabase?.databaseName) return configuredDatabase.databaseName;
  const workerName = config?.workerName || deriveProjectSlug(projectDir);
  return buildManagedD1DatabaseName(workerName, primary.name);
}

/** Cloudflare name for the primary DB: the business `database_name`, or the generated name. */
export function resolveDeclaredPrimaryD1DatabaseName(projectDir: string, workerName: string): string {
  const { config } = readProjectWranglerContext(projectDir);
  const declared = config?.d1Databases.find((database) => database.binding === 'DB')?.databaseName?.trim() ?? '';
  return declared || buildManagedD1DatabaseName(workerName, 'primary');
}

function sanitizeNameSegment(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalized) return '';
  return /^[a-z]/.test(normalized) ? normalized : `flarebase-${normalized}`;
}
