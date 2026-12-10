import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// Mock devCommand to prevent init from actually starting the dev server
const mockParseAsync = vi.fn().mockResolvedValue(undefined);
vi.mock('../src/commands/dev.js', () => ({
  devCommand: { parseAsync: mockParseAsync },
}));

const GIT_DEPENDENCY = 'git+https://github.com/eslizn/flarebase.git#v1.0.0';

function workspaceRunner(projectDir: string): string {
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  return `node -- "${relative(projectDir, cli).replace(/\\/g, '/')}"`;
}

describe('CLI: init command', () => {
  let testDir: string;
  let originalCwd: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `flarebase-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
    originalCwd = process.cwd();
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Restore CWD since init does process.chdir()
    process.chdir(originalCwd);
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should scaffold full project structure via initCommand', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    await initCommand.parseAsync([testDir], { from: 'user' });

    // Verify all expected files were created by the actual init logic
    expect(existsSync(join(testDir, 'flarebase.config.ts'))).toBe(true);
    expect(existsSync(join(testDir, 'config', 'rate-limits.ts'))).toBe(true);
    expect(existsSync(join(testDir, 'functions'))).toBe(true);
    expect(existsSync(join(testDir, 'functions', 'health.ts'))).toBe(true);
    expect(existsSync(join(testDir, '.env.development'))).toBe(false);
    expect(readFileSync(join(testDir, '.env.example'), 'utf-8')).toBe(
      readFileSync(new URL('../../../.env.example', import.meta.url), 'utf-8'),
    );
    expect(existsSync(join(testDir, '.env.development.example'))).toBe(false);
    expect(existsSync(join(testDir, '.env.release.example'))).toBe(false);
    expect(existsSync(join(testDir, '.gitignore'))).toBe(true);
    expect(existsSync(join(testDir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(testDir, '.github', 'copilot-instructions.md'))).toBe(true);
    expect(existsSync(join(testDir, 'package.json'))).toBe(true);
    const generatedPackage = JSON.parse(readFileSync(join(testDir, 'package.json'), 'utf-8')) as {
      engines?: { node?: string };
    };
    expect(generatedPackage.engines?.node).toBe('>=26.0.0');
    expect(existsSync(join(testDir, 'wrangler.toml'))).toBe(true);
    expect(existsSync(join(testDir, 'node_modules', '@flarebase', 'shared', 'package.json'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'src', 'index.ts'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'src', 'generated-config.ts'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'flarebase.test.config.ts'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'admin-build', 'index.html'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'admin-build', '_app', 'version.json'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'app-assets', 'admin', 'index.html'))).toBe(true);
    expect(existsSync(join(testDir, '.flarebase', 'runtime', 'server', 'app-assets', 'admin', '_app', 'version.json'))).toBe(true);
  });

  it('forwards the explicitly selected env file to dev without adding --open', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const path = join(testDir, '.env.instance');
    writeFileSync(path, '# Selected configuration\n');
    await initCommand.parseAsync([testDir, '--env-file', '.env.instance'], { from: 'user' });
    expect(mockParseAsync).toHaveBeenCalledExactlyOnceWith(['--env-file', path], { from: 'user' });
    expect(readFileSync(path, 'utf-8')).toBe('# Selected configuration\n');
  });

  it('should allow init scaffolding without starting dev via --no-dev', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    expect(existsSync(join(testDir, 'flarebase.config.ts'))).toBe(true);
    expect(mockParseAsync).not.toHaveBeenCalled();
    expect(process.cwd()).toBe(originalCwd);
  });

  it('should merge FlareBase scripts and dependencies into an existing package.json', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    writeFileSync(
      join(testDir, 'package.json'),
      JSON.stringify({
        name: 'existing-app',
        private: true,
        type: 'module',
        scripts: {
          test: 'vitest',
        },
        engines: { node: '>=22.0.0', npm: '>=12' },
        dependencies: { flarebase: GIT_DEPENDENCY },
      }, null, 2),
    );

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    const packageJson = JSON.parse(readFileSync(join(testDir, 'package.json'), 'utf-8')) as {
      name: string;
      scripts: Record<string, string>;
      engines?: Record<string, string>;
      dependencies?: Record<string, string>;
    };

    expect(packageJson.name).toBe('existing-app');
    expect(packageJson.scripts.test).toBe('vitest');
    expect(packageJson.scripts.dev).toBe('node -- scripts/flarebase.mjs dev');
    expect(packageJson.scripts.deploy).toBe('node -- scripts/flarebase.mjs deploy');
    expect(packageJson.scripts.typegen).toBe('node -- scripts/flarebase.mjs typegen');
    expect(packageJson.engines).toEqual({ node: '>=26.0.0', npm: '>=12' });
    expect(packageJson.dependencies).toEqual({ flarebase: GIT_DEPENDENCY });
    expect(readFileSync(join(testDir, 'scripts', 'flarebase.mjs'), 'utf-8')).toContain("from 'flarebase/tooling'");
  });

  it('preserves a custom Node.js engine constraint', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const manifest = join(testDir, 'package.json');
    writeFileSync(manifest, JSON.stringify({ engines: { node: '26.x' } }));

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    expect(JSON.parse(readFileSync(manifest, 'utf-8')).engines.node).toBe('26.x');
  });

  it('should append missing FlareBase ignore rules to an existing .gitignore', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    writeFileSync(
      join(testDir, '.gitignore'),
      ['dist/', 'coverage/', 'custom.env'].join('\n') + '\n',
    );

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    const gitignore = readFileSync(join(testDir, '.gitignore'), 'utf-8');

    expect(gitignore).toContain('dist/\n');
    expect(gitignore).toContain('coverage/\n');
    expect(gitignore).toContain('custom.env\n');
    expect(gitignore).toContain('node_modules/\n');
    expect(gitignore).toContain('.env\n.env.*\n!.env.example\n');
    expect(gitignore).toContain('.flarebase/\n');
    expect(gitignore.match(/^dist\/$/gm)).toHaveLength(1);
  });

  it('should create FlareBase AI hint files for generated projects', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    const agents = readFileSync(join(testDir, 'AGENTS.md'), 'utf-8');
    const copilot = readFileSync(join(testDir, '.github', 'copilot-instructions.md'), 'utf-8');

    expect(agents).toContain('# FlareBase AI Instructions');
    expect(agents).toContain('Check `flarebase.config.ts`');
    expect(agents).toContain('Never expose service keys');
    expect(agents).toContain('node_modules/@eslizn/flarebase/README.md');
    expect(copilot).toContain('# FlareBase Copilot Instructions');
    expect(copilot).toContain('node_modules/@eslizn/flarebase/README.md');
    expect(copilot).toContain('Choose the SDK by trust boundary');
    expect(copilot).toContain('type declarations');
  });

  it('should preserve existing guidance files while refreshing the managed FlareBase block', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    writeFileSync(
      join(testDir, 'AGENTS.md'),
      [
        '# Team Notes',
        '',
        'Keep changelogs short.',
        '',
        '<!-- flarebase:ai-hints:start -->',
        'old block',
        '<!-- flarebase:ai-hints:end -->',
        '',
      ].join('\n'),
    );
    mkdirSync(join(testDir, '.github'), { recursive: true });
    writeFileSync(
      join(testDir, '.github', 'copilot-instructions.md'),
      ['# Existing Copilot Rules', '', 'Prefer small diffs.'].join('\n'),
    );

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    const agents = readFileSync(join(testDir, 'AGENTS.md'), 'utf-8');
    const copilot = readFileSync(join(testDir, '.github', 'copilot-instructions.md'), 'utf-8');

    expect(agents).toContain('# Team Notes');
    expect(agents).toContain('Keep changelogs short.');
    expect(agents).not.toContain('old block');
    expect(agents).toContain('# FlareBase AI Instructions');
    expect(copilot).toContain('# Existing Copilot Rules');
    expect(copilot).toContain('Prefer small diffs.');
    expect(copilot).toContain('# FlareBase Copilot Instructions');
  });

  it('should preserve user-authored spacing outside the managed FlareBase block', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    writeFileSync(
      join(testDir, 'AGENTS.md'),
      [
        '# Team Notes',
        '',
        'Keep changelogs short.',
        '',
        '',
        '<!-- flarebase:ai-hints:start -->',
        'old block',
        '<!-- flarebase:ai-hints:end -->',
        '',
        '',
        'Preserve this spacing.',
        '',
      ].join('\n'),
    );

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    const agents = readFileSync(join(testDir, 'AGENTS.md'), 'utf-8');

    expect(agents).toMatch(/Keep changelogs short\.\n{3,}<!-- flarebase:ai-hints:start -->/);
    expect(agents).toMatch(/<!-- flarebase:ai-hints:end -->\n{3,}Preserve this spacing\./);
  });

  it('should forward --open to dev when auto-starting', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    const file = join(testDir, '.env.instance');
    writeFileSync(file, '');
    await initCommand.parseAsync([testDir, '--open', '--env-file', file], { from: 'user' });

    expect(mockParseAsync).toHaveBeenCalledWith(['--open', '--env-file', file], { from: 'user' });
  });

  it('should import the generated rate limit defaults from config/rate-limits.ts', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    await initCommand.parseAsync([testDir], { from: 'user' });

    const configContent = readFileSync(join(testDir, 'flarebase.config.ts'), 'utf-8');
    const rateLimitsContent = readFileSync(join(testDir, 'config', 'rate-limits.ts'), 'utf-8');

    expect(configContent).toContain("import { rateLimiting } from './config/rate-limits'");
    expect(configContent).toContain('database: {');
    expect(configContent).not.toContain('databases: {');
    expect(configContent).toContain('// storage: {');
    expect(configContent).toContain('//   buckets: {');
    expect(configContent).toContain('//     uploads: {');
    expect(configContent).toContain('Uncomment to enable R2 file storage');
    expect(configContent).toContain('rateLimiting,');
    expect(configContent).toContain('access: {');
    expect(configContent).not.toContain('rules: {');
    expect(configContent).not.toContain('shared: {');
    expect(configContent).toContain('// posts: {');
    expect(configContent).toContain('access policies are bypassed during development');
    expect(configContent).toContain('enable deny-by-default access');
    expect(configContent).toContain('write: (auth) => auth !== null');
    expect(configContent).toContain('handlers.lifecycle / handlers.actions / handlers.timers');
    expect(configContent).toContain('// room: {');
    expect(configContent).not.toContain('// rooms: {');
    expect(configContent).toContain("PING: (_payload, room) => {");

    expect(rateLimitsContent).toContain('global:');
    expect(rateLimitsContent).toContain('db:');
    expect(rateLimitsContent).toContain('storage:');
    expect(rateLimitsContent).toContain('functions:');
    expect(rateLimitsContent).toContain('auth:');
    expect(rateLimitsContent).toContain('authSignin:');
    expect(rateLimitsContent).toContain('authSignup:');
    expect(rateLimitsContent).toContain('events:');
    expect(rateLimitsContent).toContain("namespaceId: '1008'");
  });

  it('should create runnable project metadata for dev and deploy flows', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    await initCommand.parseAsync([testDir], { from: 'user' });

    const packageJson = readFileSync(join(testDir, 'package.json'), 'utf-8');
    const wranglerToml = readFileSync(join(testDir, 'wrangler.toml'), 'utf-8');
    const functionTemplate = readFileSync(join(testDir, 'functions', 'health.ts'), 'utf-8');
    const agents = readFileSync(join(testDir, 'AGENTS.md'), 'utf-8');
    const copilot = readFileSync(join(testDir, '.github', 'copilot-instructions.md'), 'utf-8');
    const runtimeConfigShim = readFileSync(join(testDir, '.flarebase', 'runtime', 'server', 'src', 'generated-config.ts'), 'utf-8');
    const runtimeTestConfigShim = readFileSync(join(testDir, '.flarebase', 'runtime', 'server', 'flarebase.test.config.ts'), 'utf-8');
    const runtimeAdminIndex = readFileSync(join(testDir, '.flarebase', 'runtime', 'server', 'admin-build', 'index.html'), 'utf-8');

    expect(packageJson).toContain(`"name": "${basename(testDir)}"`);
    expect(JSON.parse(packageJson).scripts.dev).toBe(`${workspaceRunner(testDir)} dev`);
    expect(JSON.parse(packageJson).scripts.deploy).toBe(`${workspaceRunner(testDir)} deploy`);
    expect(JSON.parse(packageJson).dependencies).toBeUndefined();
    expect(wranglerToml).toContain(`name = "${basename(testDir)}"`);
    expect(wranglerToml).toContain('main = ".flarebase/runtime/server/src/index.ts"');
    expect(wranglerToml).toContain('directory = ".flarebase/runtime/server/app-assets"');
    expect(wranglerToml).not.toContain('[durable_objects]');
    expect(wranglerToml).not.toContain('[[migrations]]');
    expect(wranglerToml).not.toContain('new_sqlite_classes');
    expect(runtimeConfigShim).toContain("import config from '../../../../flarebase.config.ts'");
    expect(runtimeTestConfigShim).toContain("import config from './src/generated-config.ts'");
    expect(runtimeAdminIndex).toContain('href="/admin/_app/');
    expect(runtimeAdminIndex).toContain('base: "/admin"');
    expect(functionTemplate).toContain('export const GET');
    expect(functionTemplate).toContain('ok: true');
    expect(agents).toContain('This repository uses FlareBase.');
    expect(copilot).toContain('Inspect `flarebase.config.ts`');
  });

  it('should derive unique package and worker names for generic flarebase folders', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const nestedDir = join(testDir, 'collab-board', 'flarebase');

    mkdirSync(join(testDir, 'collab-board'), { recursive: true });
    await initCommand.parseAsync([nestedDir], { from: 'user' });

    const packageJson = readFileSync(join(nestedDir, 'package.json'), 'utf-8');
    const wranglerToml = readFileSync(join(nestedDir, 'wrangler.toml'), 'utf-8');

    expect(packageJson).toContain('"name": "collab-board-flarebase"');
    expect(wranglerToml).toContain('name = "collab-board-flarebase"');
  });

  it('should point nested projects at the workspace CLI when initialized from source', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const monorepoRoot = join(testDir, 'repo');
    const nestedDir = join(monorepoRoot, 'example-app', 'web', 'story-cam', 'flarebase');

    mkdirSync(join(monorepoRoot, 'example-app', 'web', 'story-cam'), { recursive: true });

    await initCommand.parseAsync([nestedDir, '--no-dev'], { from: 'user' });

    const packageJson = readFileSync(join(nestedDir, 'package.json'), 'utf-8');

    expect(JSON.parse(packageJson).scripts.dev).toBe(`${workspaceRunner(nestedDir)} dev`);
    expect(JSON.parse(packageJson).scripts.deploy).toBe(`${workspaceRunner(nestedDir)} deploy`);
    expect(JSON.parse(packageJson).scripts.typegen).toBe(`${workspaceRunner(nestedDir)} typegen`);
    expect(packageJson).not.toContain('"devDependencies"');
  });

  it('should omit the R2 STORAGE binding when --no-storage is passed', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    await initCommand.parseAsync([testDir, '--no-dev', '--no-storage'], { from: 'user' });

    const wranglerToml = readFileSync(join(testDir, 'wrangler.toml'), 'utf-8');
    expect(wranglerToml).not.toContain('[[r2_buckets]]');
    expect(wranglerToml).not.toContain('binding = "STORAGE"');
    expect(wranglerToml).toContain('[[kv_namespaces]]');
    expect(wranglerToml).toContain('[[d1_databases]]');
  });

  it('scaffolds GitHub Packages imports and .npmrc when @eslizn/flarebase is configured', async () => {
    const { initCommand } = await import('../src/commands/init.js');

    writeFileSync(
      join(testDir, 'package.json'),
      JSON.stringify({
        name: 'scoped-app',
        private: true,
        type: 'module',
        dependencies: { '@eslizn/flarebase': 'canary' },
      }, null, 2),
    );

    await initCommand.parseAsync([testDir, '--no-dev'], { from: 'user' });

    expect(readFileSync(join(testDir, 'scripts', 'flarebase.mjs'), 'utf-8')).toContain(
      "from '@eslizn/flarebase/tooling'",
    );
    expect(readFileSync(join(testDir, 'flarebase.config.ts'), 'utf-8')).toContain(
      "from '@eslizn/flarebase'",
    );
    expect(readFileSync(join(testDir, 'functions', 'health.ts'), 'utf-8')).toContain(
      "from '@eslizn/flarebase'",
    );
    expect(readFileSync(join(testDir, '.npmrc'), 'utf-8')).toBe(
      '@eslizn:registry=https://npm.pkg.github.com\n',
    );
  });
});
