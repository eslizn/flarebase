import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { __runtimeScaffoldTestUtils } from '../src/lib/runtime-scaffold.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/');
}

describe('runtime scaffold path utilities', () => {
  it('uses the dashboard path declared by the selected server manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'flarebase-runtime-sources-'));
    tempDirs.push(root);
    const server = join(root, 'server');
    const manifestPath = join(server, 'package.json');
    mkdirSync(join(server, 'src'), { recursive: true });
    mkdirSync(join(server, 'admin-build'), { recursive: true });
    writeFileSync(join(server, 'src', 'index.ts'), 'export {};');
    writeFileSync(join(server, 'admin-build', 'index.html'), '<title>Other build</title>');
    writeFileSync(manifestPath, JSON.stringify({
      flarebaseRuntime: { source: 'src', dashboard: '../dashboard/build' },
    }));

    expect(() => __runtimeScaffoldTestUtils.readRuntimeSources(manifestPath)).toThrow(/Runtime asset is missing/);
    const dashboard = join(root, 'dashboard', 'build');
    mkdirSync(dashboard, { recursive: true });
    writeFileSync(join(dashboard, 'index.html'), '<title>Selected build</title>');
    expect(__runtimeScaffoldTestUtils.readRuntimeSources(manifestPath)).toEqual({
      sourceDir: join(server, 'src'),
      dashboardDir: dashboard,
    });
  });

  it('rejects symbolic links in runtime and frontend copy trees', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'flarebase-runtime-copy-'));
    tempDirs.push(fixtureRoot);
    const sourceRoot = join(fixtureRoot, 'source');
    const targetRoot = join(fixtureRoot, 'target');
    const outsideFile = join(fixtureRoot, 'outside-secret.txt');
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(join(sourceRoot, 'index.html'), '<!doctype html>\n', 'utf-8');
    writeFileSync(outsideFile, 'must-not-be-bundled\n', 'utf-8');
    symlinkSync(outsideFile, join(sourceRoot, 'leak.txt'), 'file');

    expect(() => __runtimeScaffoldTestUtils.copyRuntimeDir(sourceRoot, targetRoot)).toThrow(
      /Refusing to bundle symbolic link from runtime or frontend assets/,
    );
    expect(existsSync(targetRoot)).toBe(false);
  });






  it('uses absolute junction targets for Windows-style materialized links', () => {
    const linkPath = 'D:\\bundle\\node_modules\\.pnpm\\wrangler@4.40.2\\node_modules\\miniflare';
    const destinationPath = 'D:\\bundle\\node_modules\\.pnpm\\miniflare@4.40.2\\node_modules\\miniflare';

    expect(normalizePath(
      __runtimeScaffoldTestUtils.buildDirectoryLinkTarget(linkPath, destinationPath, 'win32'),
    )).toBe('D:/bundle/node_modules/.pnpm/miniflare@4.40.2/node_modules/miniflare');
  });

  it('uses relative symlink targets for POSIX materialized links', () => {
    const linkPath = '/bundle/node_modules/.pnpm/wrangler@4.40.2/node_modules/miniflare';
    const destinationPath = '/bundle/node_modules/.pnpm/miniflare@4.40.2/node_modules/miniflare';

    expect(
      __runtimeScaffoldTestUtils.buildDirectoryLinkTarget(linkPath, destinationPath, 'darwin'),
    ).toBe('../../miniflare@4.40.2/node_modules/miniflare');
  });

  it('resolves package directories from pnpm package stores when no top-level entry exists', () => {
    const candidateRoot = mkdtempSync(join(tmpdir(), 'flarebase-runtime-scaffold-'));
    tempDirs.push(candidateRoot);

    const packageDir = join(
      candidateRoot,
      '.pnpm',
      'unenv@2.0.0-rc.24',
      'node_modules',
      'unenv',
    );
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: 'unenv', version: '2.0.0-rc.24' }),
      'utf-8',
    );

    expect(
      __runtimeScaffoldTestUtils.resolvePackageDirectoryPath('unenv', [candidateRoot]),
    ).toBe(resolve(packageDir));
  });

  it('follows a parent package resolution when multiple pnpm store versions exist', () => {
    const candidateRoot = mkdtempSync(join(tmpdir(), 'flarebase-runtime-scaffold-'));
    tempDirs.push(candidateRoot);

    const wranglerDir = join(
      candidateRoot,
      '.pnpm',
      'wrangler@4.70.0',
      'node_modules',
      'wrangler',
    );
    const miniflarePreferredDir = join(
      candidateRoot,
      '.pnpm',
      'miniflare@4.20260301.1',
      'node_modules',
      'miniflare',
    );
    const miniflareStaleDir = join(
      candidateRoot,
      '.pnpm',
      'miniflare@4.20250906.0',
      'node_modules',
      'miniflare',
    );
    const zodDir = join(candidateRoot, '.pnpm', 'zod@4.3.6', 'node_modules', 'zod');

    mkdirSync(join(wranglerDir, 'node_modules'), { recursive: true });
    mkdirSync(miniflarePreferredDir, { recursive: true });
    mkdirSync(miniflareStaleDir, { recursive: true });
    mkdirSync(zodDir, { recursive: true });

    writeFileSync(
      join(wranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', version: '4.70.0', dependencies: { miniflare: '4.20260301.1' } }),
      'utf-8',
    );
    writeFileSync(
      join(miniflarePreferredDir, 'package.json'),
      JSON.stringify({ name: 'miniflare', version: '4.20260301.1' }),
      'utf-8',
    );
    writeFileSync(
      join(miniflareStaleDir, 'package.json'),
      JSON.stringify({ name: 'miniflare', version: '4.20250906.0', dependencies: { zod: '3.22.3' } }),
      'utf-8',
    );
    writeFileSync(
      join(zodDir, 'package.json'),
      JSON.stringify({ name: 'zod', version: '4.3.6' }),
      'utf-8',
    );

    symlinkSync(resolve(wranglerDir), join(candidateRoot, 'wrangler'), 'dir');
    symlinkSync(resolve(zodDir), join(candidateRoot, 'zod'), 'dir');
    symlinkSync(resolve(miniflarePreferredDir), join(wranglerDir, 'node_modules', 'miniflare'), 'dir');

    const selections = __runtimeScaffoldTestUtils.resolveRuntimePackageSelections(
      ['wrangler', 'zod'],
      [candidateRoot],
    );
    const miniflareSelection = selections.find((selection) => selection.packageName === 'miniflare');

    expect(realpathSync(miniflareSelection!.packageDir)).toBe(realpathSync(miniflarePreferredDir));
  });

  it('preserves the CLI wrangler dependency graph when an older server wrangler also exists', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'flarebase-runtime-scaffold-'));
    tempDirs.push(fixtureRoot);

    const serverRoot = join(fixtureRoot, 'server-node_modules');
    const cliRoot = join(fixtureRoot, 'cli-node_modules');
    const serverWranglerDir = join(serverRoot, '.pnpm', 'wrangler@4.70.0-server', 'node_modules', 'wrangler');
    const cliWranglerDir = join(cliRoot, '.pnpm', 'wrangler@4.70.0-cli', 'node_modules', 'wrangler');
    const serverMiniflareDir = join(serverRoot, '.pnpm', 'miniflare@4.20250906.0', 'node_modules', 'miniflare');
    const cliMiniflareDir = join(cliRoot, '.pnpm', 'miniflare@4.20260301.1', 'node_modules', 'miniflare');

    mkdirSync(join(dirname(serverWranglerDir), 'wrangler'), { recursive: true });
    mkdirSync(join(dirname(cliWranglerDir), 'wrangler'), { recursive: true });
    mkdirSync(serverMiniflareDir, { recursive: true });
    mkdirSync(cliMiniflareDir, { recursive: true });

    writeFileSync(
      join(serverWranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', version: '4.70.0', dependencies: { miniflare: '4.20250906.0' } }),
      'utf-8',
    );
    writeFileSync(
      join(cliWranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', version: '4.70.0', dependencies: { miniflare: '4.20260301.1' } }),
      'utf-8',
    );
    writeFileSync(
      join(serverMiniflareDir, 'package.json'),
      JSON.stringify({ name: 'miniflare', version: '4.20250906.0' }),
      'utf-8',
    );
    writeFileSync(
      join(cliMiniflareDir, 'package.json'),
      JSON.stringify({ name: 'miniflare', version: '4.20260301.1' }),
      'utf-8',
    );

    symlinkSync(resolve(serverWranglerDir), join(serverRoot, 'wrangler'), 'dir');
    symlinkSync(resolve(cliWranglerDir), join(cliRoot, 'wrangler'), 'dir');
    symlinkSync(resolve(serverMiniflareDir), join(dirname(serverWranglerDir), 'miniflare'), 'dir');
    symlinkSync(resolve(cliMiniflareDir), join(dirname(cliWranglerDir), 'miniflare'), 'dir');

    const wranglerSelection = __runtimeScaffoldTestUtils.resolvePackageSelectionFromManifestCandidates(
      'wrangler',
      [join(cliWranglerDir, 'package.json'), join(serverWranglerDir, 'package.json')],
    );
    expect(realpathSync(wranglerSelection!.packageDir)).toBe(realpathSync(cliWranglerDir));

    const selections = __runtimeScaffoldTestUtils.resolveRuntimePackageSelectionsFromInitialSelections(
      [wranglerSelection!],
      [serverRoot, cliRoot],
    );
    const miniflareSelection = selections.find((selection) => selection.packageName === 'miniflare');

    expect(miniflareSelection?.manifestPath).toBe(realpathSync(join(cliMiniflareDir, 'package.json')));
    expect(realpathSync(miniflareSelection!.packageDir)).toBe(realpathSync(cliMiniflareDir));
  });

  it('realpaths symlink manifest candidates before resolving portable wrangler dependencies', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'flarebase-runtime-scaffold-'));
    tempDirs.push(fixtureRoot);

    const cliRoot = join(fixtureRoot, 'cli-node_modules');
    const cliWranglerDir = join(cliRoot, '.pnpm', 'wrangler@4.70.0-cli', 'node_modules', 'wrangler');
    const cliMiniflareDir = join(cliRoot, '.pnpm', 'miniflare@4.20260301.1', 'node_modules', 'miniflare');

    mkdirSync(cliWranglerDir, { recursive: true });
    mkdirSync(cliMiniflareDir, { recursive: true });

    writeFileSync(
      join(cliWranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', version: '4.70.0', dependencies: { miniflare: '4.20260301.1' } }),
      'utf-8',
    );
    writeFileSync(
      join(cliMiniflareDir, 'package.json'),
      JSON.stringify({ name: 'miniflare', version: '4.20260301.1' }),
      'utf-8',
    );

    symlinkSync(resolve(cliWranglerDir), join(cliRoot, 'wrangler'), 'dir');
    symlinkSync(resolve(cliMiniflareDir), join(dirname(cliWranglerDir), 'miniflare'), 'dir');

    const wranglerSelection = __runtimeScaffoldTestUtils.resolvePackageSelectionFromManifestCandidates(
      'wrangler',
      [join(cliRoot, 'wrangler', 'package.json')],
    );

    expect(wranglerSelection?.manifestPath).toBe(realpathSync(join(cliWranglerDir, 'package.json')));
    expect(wranglerSelection?.packageDir).toBe(resolve(cliRoot, 'wrangler'));

    const selections = __runtimeScaffoldTestUtils.resolveRuntimePackageSelectionsFromInitialSelections(
      [wranglerSelection!],
      [cliRoot],
    );
    const miniflareSelection = selections.find((selection) => selection.packageName === 'miniflare');

    expect(miniflareSelection?.manifestPath).toBe(realpathSync(join(cliMiniflareDir, 'package.json')));
    expect(realpathSync(miniflareSelection!.packageDir)).toBe(realpathSync(cliMiniflareDir));
  });

  it('omits [[r2_buckets]] in buildDefaultWranglerToml when includeStorage is false', async () => {
    const { buildDefaultWranglerToml } = await import('../src/lib/runtime-scaffold.js');
    const withStorage = buildDefaultWranglerToml(undefined, 'demo-app');
    const withoutStorage = buildDefaultWranglerToml(undefined, 'demo-app', { includeStorage: false });

    expect(withStorage).toContain('[[r2_buckets]]');
    expect(withStorage).toContain('binding = "STORAGE"');
    expect(withStorage).not.toContain('[durable_objects]');
    expect(withStorage).not.toContain('[[migrations]]');
    expect(withoutStorage).not.toContain('[[r2_buckets]]');
    expect(withoutStorage).not.toContain('binding = "STORAGE"');
    expect(withoutStorage).toContain('[[kv_namespaces]]');
  });

  it('copies admin extension assets into admin/extensions and validates declared modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'flarebase-admin-ext-'));
    tempDirs.push(root);
    const projectDir = join(root, 'app');
    const extDir = join(projectDir, 'admin-ext');
    const assetsDir = join(root, 'assets');
    mkdirSync(join(extDir, 'widgets'), { recursive: true });
    writeFileSync(join(extDir, 'widgets', 'orders.js'), 'export {};\n', 'utf-8');

    __runtimeScaffoldTestUtils.copyAdminExtensionsBuild(projectDir, assetsDir, {
      directory: './admin-ext',
      modules: ['widgets/orders.js'],
    });
    expect(existsSync(join(assetsDir, 'admin', 'extensions', 'widgets', 'orders.js'))).toBe(true);

    expect(() => __runtimeScaffoldTestUtils.copyAdminExtensionsBuild(projectDir, assetsDir, {
      directory: './missing-ext',
    })).toThrow(/Admin extensions directory is missing/);

    expect(() => __runtimeScaffoldTestUtils.copyAdminExtensionsBuild(projectDir, assetsDir, {
      directory: './admin-ext',
      modules: ['widgets/missing.js'],
    })).toThrow(/Admin extension module is missing/);

    expect(() => __runtimeScaffoldTestUtils.copyAdminExtensionsBuild(projectDir, assetsDir, {
      directory: './admin-ext',
      modules: ['../outside.js'],
    })).toThrow(/escapes admin extensions directory/);
  });
});
