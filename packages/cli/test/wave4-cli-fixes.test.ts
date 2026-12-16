import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateTypes } from '../src/commands/typegen.js';
import { _internals as keysInternals } from '../src/commands/keys.js';
import { resolveUpgradeDependency } from '../src/commands/upgrade.js';
import {
  removeEmailOverrideForLocale,
  setEmailSubject,
  setEmailTemplateForLocale,
  updateColumn,
} from '../src/lib/config-editor.js';
import { normalizeLegacyFlareBaseAssetsDirectory } from '../src/lib/deploy-shared.js';
import { normalizeFrontendMountPath } from '../src/lib/frontend-config.js';
import { removeEnvValue, upsertEnvFile, upsertEnvValue } from '../src/lib/local-secrets.js';

describe('Wave 4 CLI fixes', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'fb-wave4-cli-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles disabled or overridden system fields and deduplicates colliding interface names in typegen', () => {
    const output = generateTypes({
      database: {
        tables: {
          blog_post: {
            schema: {
              id: { type: 'number', required: true },
              updatedAt: false,
              tags: { type: 'json' },
            },
          },
          blog_posts: {
            schema: {
              title: { type: 'string', required: true },
            },
          },
        },
      },
    });

    const blogPostSection = output.slice(
      output.indexOf('export interface BlogPost {'),
      output.indexOf('export interface BlogPost2 {'),
    );
    expect(blogPostSection).toContain('  id: number;');
    expect(blogPostSection).not.toContain('  updatedAt: string;');
    expect(output).toContain('export interface BlogPost2 {');
    expect(output).toContain('  blog_post: BlogPost;');
    expect(output).toContain('  blog_posts: BlogPost2;');
  });

  it('round-trips AST properties, newlines, and hyphenated locales cleanly in config-editor', async () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      [
        "import { defineConfig } from '@flarebase/shared';",
        '',
        'export default defineConfig({',
        '  database: {',
        '    tables: {',
        '      orders: {',
        '        schema: {',
        '          status: {',
        "            type: 'string',",
        "            enum: ['open', 'closed'],",
        '            references: { table: \'users\', column: \'id\', onDelete: \'cascade\' },',
        '          },',
        '          delta: { type: \'number\', min: -10, max: 10 },',
        '        },',
        '      },',
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf-8',
    );

    const opts = { configPath: configFile, backup: false };
    await updateColumn(opts, 'orders', 'status', { required: true });
    await updateColumn(opts, 'orders', 'delta', { max: 25 });
    await setEmailSubject(opts, 'verification', 'Verify\nAccount');
    await setEmailTemplateForLocale(opts, 'verification', 'en', 'Hello world');
    await setEmailTemplateForLocale(opts, 'verification', 'pt-BR', 'Olá mundo');

    const written = readFileSync(configFile, 'utf-8');
    expect(written).toContain("enum: ['open', 'closed']");
    expect(written).toContain("references: { table: 'users', column: 'id', onDelete: 'cascade' }");
    expect(written).toContain('min: -10, max: 25');
    expect(written).toContain("'Verify\\nAccount'");
    expect(written).toContain("'pt-BR': `Olá mundo`");

    await removeEmailOverrideForLocale(opts, 'verification', 'template', 'pt-BR');
    const afterRemoval = readFileSync(configFile, 'utf-8');
    expect(afterRemoval).not.toContain('pt-BR');
    expect(afterRemoval).toContain('verification: `Hello world`');
  });

  it('distinguishes lenient readSecretsJson from strict readSecretsJsonStrict', () => {
    const flarebaseDir = join(tmpDir, '.flarebase');
    mkdirSync(flarebaseDir, { recursive: true });
    expect(keysInternals.readSecretsJsonStrict(tmpDir)).toBeNull();

    writeFileSync(join(flarebaseDir, 'secrets.json'), '{broken', 'utf-8');
    expect(keysInternals.readSecretsJson(tmpDir)).toBeNull();
    expect(() => keysInternals.readSecretsJsonStrict(tmpDir)).toThrow();
  });

  it('writes env files atomically with 0600 permissions and no leftover temp files', () => {
    const envPath = join(tmpDir, '.env.local');
    upsertEnvFile(envPath, { SECRET_A: '1' }, '# Managed');
    upsertEnvValue(envPath, 'SECRET_B', '2', '# Managed');
    removeEnvValue(envPath, 'SECRET_A');

    const contents = readFileSync(envPath, 'utf-8');
    expect(contents).not.toContain('SECRET_A=');
    expect(contents).toContain('SECRET_B=2');
    expect(readdirSync(tmpDir)).toEqual(['.env.local']);
    if (process.platform !== 'win32') {
      expect(statSync(envPath).mode & 0o777).toBe(0o600);
    }
  });

  it('ignores TOML comments when rewriting legacy FlareBase [assets] directory', () => {
    const input = [
      'name = "demo"',
      '# [assets]',
      '# directory = ".flarebase/runtime/server/admin-build"',
      '',
      '[assets]',
      "binding = 'ASSETS'",
      "directory = '.flarebase/runtime/server/admin-build'",
      '',
    ].join('\n');

    const result = normalizeLegacyFlareBaseAssetsDirectory(input);
    expect(result.changed).toBe(true);
    expect(result.normalized).toContain('# directory = ".flarebase/runtime/server/admin-build"');
    expect(result.normalized).toContain('directory = ".flarebase/runtime/server/app-assets"');
  });

  it('validates upgrade dependency versions and frontend mountPath normalization', () => {
    expect(
      resolveUpgradeDependency({ name: '@eslizn/flarebase', spec: '^0.5.0' }, 'v1.2.3'),
    ).toEqual({ name: '@eslizn/flarebase', spec: '1.2.3' });
    expect(
      resolveUpgradeDependency({ name: '@eslizn/flarebase', spec: '^0.5.0' }, 'canary'),
    ).toEqual({ name: '@eslizn/flarebase', spec: 'canary' });

    expect(normalizeFrontendMountPath('/app/')).toBe('/app');
    expect(() => normalizeFrontendMountPath('/../secret')).toThrow(/traversal/i);
    expect(() => normalizeFrontendMountPath('/admin/sub')).toThrow(/reserved/i);
  });
});
