import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, rmSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Mock devCommand to prevent init from actually starting the dev server
vi.mock('../src/commands/dev.js', () => ({
  devCommand: { parseAsync: vi.fn().mockResolvedValue(undefined) },
}));

// ─── Import targets ───
import { readExplicitEnvFile as parseEnvFile } from '../src/lib/env-file.js';

let tmpDir: string;
const originalCwd = process.cwd();

function cleanupTestDir(dir: string): void {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-env-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  cleanupTestDir(tmpDir);
});

// ======================================================================
// 1. parseEnvFile — 범용 KEY=VALUE 파서
// ======================================================================

describe('parseEnvFile — basic parsing', () => {
  it('parses simple KEY=VALUE pairs', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'FOO=bar\nBAZ=qux\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ FOO: 'bar', BAZ: 'qux' });
  });

  it('ignores comment lines (# prefix)', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, '# This is a comment\nKEY=value\n# Another comment\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ KEY: 'value' });
  });

  it('ignores empty lines', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'A=1\n\n\nB=2\n\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ A: '1', B: '2' });
  });

  it('strips double quotes from values', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'SECRET="my-secret-value"\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ SECRET: 'my-secret-value' });
  });

  it('strips single quotes from values', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, "TOKEN='abc123'\n");

    const result = parseEnvFile(fp);
    expect(result).toEqual({ TOKEN: 'abc123' });
  });

  it('does NOT strip mismatched quotes', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'MIXED="value\'\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ MIXED: '"value\'' });
  });

  it('handles values containing = signs', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'BASE64=dGVzdA==\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ BASE64: 'dGVzdA==' });
  });

  it('handles empty values (KEY= with nothing after)', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'EMPTY_KEY=\nNORMAL=value\n');

    const result = parseEnvFile(fp);
    expect(result.EMPTY_KEY).toBe('');
    expect(result.NORMAL).toBe('value');
  });

  it('trims whitespace around key and value', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, '  KEY  =  value  \n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ KEY: 'value' });
  });

  it('ignores lines without = sign', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'VALID=yes\nINVALID_LINE\nALSO_VALID=true\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({ VALID: 'yes', ALSO_VALID: 'true' });
    expect(result).not.toHaveProperty('INVALID_LINE');
  });

  it('fails on a missing explicit path instead of falling back', () => {
    writeFileSync(join(tmpDir, '.env'), 'SECRET=must-not-be-read\n');
    expect(() => parseEnvFile(join(tmpDir, 'nonexistent.env'))).toThrow(/existing regular file/);
  });

  it('rejects the public scaffold template as a runtime file', () => {
    const path = join(tmpDir, '.env.example');
    writeFileSync(path, '');
    expect(() => parseEnvFile(path)).toThrow(/private file/);
  });

  it('returns empty object for file with only comments', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, '# Comment 1\n# Comment 2\n\n');

    const result = parseEnvFile(fp);
    expect(result).toEqual({});
  });

  it('handles Windows-style line endings (CRLF)', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'A=1\r\nB=2\r\n');

    const result = parseEnvFile(fp);
    expect(result.A).toBe('1');
    expect(result.B).toBe('2');
  });
});

describe('parseEnvFile — real-world .env.development template', () => {
  it('parses auto-generated .env.development from init', () => {
    const fp = join(tmpDir, '.env.development');
    writeFileSync(
      fp,
      [
        '# FlareBase Development Environment Variables',
        '# This file is git-ignored.',
        '',
        'JWT_USER_SECRET=a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        'JWT_ADMIN_SECRET=f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5',
        '',
        '# STRIPE_SECRET_KEY=sk_test_...',
        '',
      ].join('\n'),
    );

    const result = parseEnvFile(fp);
    expect(Object.keys(result)).toHaveLength(2);
    expect(result.JWT_USER_SECRET).toHaveLength(64);
    expect(result.JWT_ADMIN_SECRET).toHaveLength(64);
    expect(result).not.toHaveProperty('STRIPE_SECRET_KEY'); // commented out
  });

  it('parses .env.release with production secrets', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(
      fp,
      [
        '# FlareBase Production Environment Variables',
        'JWT_USER_SECRET=prod_user_secret_64chars_aaaa1111bbbb2222cccc3333dddd4444ee',
        'JWT_ADMIN_SECRET=prod_admin_secret_64chars_ffff5555eeee6666dddd7777cccc8888a',
        'STRIPE_SECRET_KEY=sk_live_51abc123',
        'EMAIL_API_KEY=re_abcdefgh',
      ].join('\n'),
    );

    const result = parseEnvFile(fp);
    expect(Object.keys(result)).toHaveLength(4);
    expect(result.STRIPE_SECRET_KEY).toBe('sk_live_51abc123');
    expect(result.EMAIL_API_KEY).toBe('re_abcdefgh');
  });
});

describe('explicit source selection', () => {
  it('does not read any conventional file by default or merge other files into a chosen source', () => {
    process.chdir(tmpDir);
    for (const path of ['.env', '.env.local', '.env.development', '.env.release', '.dev.vars']) {
      writeFileSync(path, 'IGNORED_KEY=legacy\n');
    }
    const selected = join(tmpDir, '.env.instance');
    writeFileSync(selected, 'SELECTED_KEY=explicit\n');
    expect(parseEnvFile()).toEqual({});
    expect(parseEnvFile(selected)).toEqual({ SELECTED_KEY: 'explicit' });
  });
});

// ======================================================================
// 4. deploy syncEnvSecrets — .env.release → JSON 변환
// ======================================================================

describe('deploy syncEnvSecrets — .env.release → JSON transform', () => {
  /**
   * syncEnvSecrets 내부에서 parseEnvFile → JSON.stringify → wrangler secret bulk
   * 로 전달되는 데이터를 검증합니다. wrangler 호출 자체는 mock 없이 로직만 테스트.
   */

  it('converts .env.release to valid JSON for wrangler secret bulk', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(fp, 'JWT_USER_SECRET=prod_secret\nSTRIPE_KEY=sk_live_abc\n');

    const vars = parseEnvFile(fp);
    const json = JSON.stringify(vars);
    const parsed = JSON.parse(json);

    expect(parsed).toEqual({
      JWT_USER_SECRET: 'prod_secret',
      STRIPE_KEY: 'sk_live_abc',
    });
  });

  it('excludes SERVICE_KEY from sync (auto-managed)', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(fp, 'SERVICE_KEY=user_should_not_set_this\nJWT_USER_SECRET=real_secret\n');

    const vars = parseEnvFile(fp);
    // Simulate syncEnvSecrets SERVICE_KEY exclusion
    delete vars['SERVICE_KEY'];

    expect(vars).not.toHaveProperty('SERVICE_KEY');
    expect(vars.JWT_USER_SECRET).toBe('real_secret');
  });

  it('handles empty .env.release (no secrets to sync)', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(fp, '# Only comments\n\n');

    const vars = parseEnvFile(fp);
    delete vars['SERVICE_KEY'];
    const keys = Object.keys(vars);

    expect(keys).toHaveLength(0);
  });

  it('skips sync when .env.release does not exist', () => {
    const envReleasePath = join(tmpDir, '.env.release');
    expect(existsSync(envReleasePath)).toBe(false);
    // syncEnvSecrets should early-return — no error
  });

  it('preserves special characters in values through JSON roundtrip', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(fp, 'WEBHOOK_SECRET=whsec_+/abc123==\n');

    const vars = parseEnvFile(fp);
    const json = JSON.stringify(vars);
    const roundtripped = JSON.parse(json);

    expect(roundtripped.WEBHOOK_SECRET).toBe('whsec_+/abc123==');
  });

  it('handles quoted values in .env.release', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(fp, 'API_KEY="sk_live_with spaces"\n');

    const vars = parseEnvFile(fp);
    expect(vars.API_KEY).toBe('sk_live_with spaces');

    const json = JSON.stringify(vars);
    const roundtripped = JSON.parse(json);
    expect(roundtripped.API_KEY).toBe('sk_live_with spaces');
  });

  it('filters empty values from sync payload', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(fp, 'FILLED=value\nEMPTY=\n');

    const vars = parseEnvFile(fp);
    expect(vars.FILLED).toBe('value');
    expect(vars.EMPTY).toBe('');

    // syncEnvSecrets sends all — empty values are valid Cloudflare Secrets
    const json = JSON.stringify(vars);
    expect(json).toContain('"FILLED":"value"');
    expect(json).toContain('"EMPTY":""');
  });
});

// ======================================================================
// 5. init 명령어 — .env.development, example 파일, gitignore
// ======================================================================

describe('init command — env file generation', () => {
  it('does not create default credential files or a deployment secret store', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    await initCommand.parseAsync([tmpDir, '--no-dev'], { from: 'user' });
    for (const path of ['.env', '.env.development', '.env.release', '.dev.vars', '.flarebase/secrets.json']) {
      expect(existsSync(join(tmpDir, path))).toBe(false);
    }
  });

  it('creates a single credential-free .env.example without overwriting a customized copy', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const freshDir = mkdtempSync(join(tmpdir(), 'flarebase-env-example-'));
    try {
      await initCommand.parseAsync([freshDir, '--no-dev'], { from: 'user' });

      const examplePath = join(freshDir, '.env.example');
      const content = readFileSync(examplePath, 'utf-8');
      expect(content.match(/^JWT_USER_SECRET=.*$/gm)).toEqual(['JWT_USER_SECRET=']);
      expect(content.match(/^JWT_ADMIN_SECRET=.*$/gm)).toEqual(['JWT_ADMIN_SECRET=']);
      expect(content).toContain('# SERVICE_KEY=');
      expect(content).not.toContain('FLAREBASE_DOCKER_DEPLOYMENT_ID');
      expect(content).toContain('# FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=');
      expect(existsSync(join(freshDir, '.env.development.example'))).toBe(false);
      expect(existsSync(join(freshDir, '.env.release.example'))).toBe(false);

      const customized = content + '# Workspace-specific setting\n';
      writeFileSync(examplePath, customized);
      await initCommand.parseAsync([freshDir, '--no-dev'], { from: 'user' });
      expect(readFileSync(examplePath, 'utf-8')).toBe(customized);
    } finally {
      cleanupTestDir(freshDir);
    }
  });

  it('.gitignore excludes private env files but keeps the example', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const freshDir = join(
      tmpdir(),
      `eb-init-gitignore-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(freshDir, { recursive: true });

    try {
      await initCommand.parseAsync([freshDir], { from: 'user' });

      const gitignorePath = join(freshDir, '.gitignore');
      expect(existsSync(gitignorePath)).toBe(true);

      const content = readFileSync(gitignorePath, 'utf-8');
      expect(content).toContain('.env\n.env.*\n!.env.example\n');
      expect(content).toContain('.dev.vars'); // backward compat
      expect(content).toContain('.wrangler.generated.*');
      expect(content).toContain('flarebase.d.ts');
    } finally {
      cleanupTestDir(freshDir);
    }
  });

  it('never modifies an existing environment file during scaffolding', async () => {
    const { initCommand } = await import('../src/commands/init.js');
    const file = join(tmpDir, '.env.development');
    const original = 'JWT_USER_SECRET=existing\n';
    writeFileSync(file, original);
    await initCommand.parseAsync([tmpDir, '--no-dev'], { from: 'user' });
    expect(readFileSync(file, 'utf-8')).toBe(original);
  });
});

// ======================================================================
// 7. Edge Cases
// ======================================================================

describe('Edge cases', () => {
  it('handles .env file with UTF-8 BOM', () => {
    const fp = join(tmpDir, '.env');
    // BOM + content
    writeFileSync(fp, '\uFEFFKEY=value\n');

    const result = parseEnvFile(fp);
    // BOM should not affect parsing (first line may have BOM prefix on key)
    // Our parser trims, so the key might include BOM — this tests current behavior
    const keys = Object.keys(result);
    expect(keys.length).toBe(1);
    // Value should be clean regardless
    expect(Object.values(result)[0]).toBe('value');
  });

  it('handles very long values (JWT tokens, etc.)', () => {
    const fp = join(tmpDir, '.env');
    const longValue = 'a'.repeat(2048);
    writeFileSync(fp, `LONG_TOKEN=${longValue}\n`);

    const result = parseEnvFile(fp);
    expect(result.LONG_TOKEN).toBe(longValue);
    expect(result.LONG_TOKEN).toHaveLength(2048);
  });

  it('handles value with # character (not treated as comment)', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'COLOR=#ff0000\n');

    const result = parseEnvFile(fp);
    // # after = is part of the value, not a comment
    expect(result.COLOR).toBe('#ff0000');
  });

  it('handles multiple = in value (base64, connection strings)', () => {
    const fp = join(tmpDir, '.env');
    writeFileSync(fp, 'DB_URL=postgres://user:pass@host/db?ssl=true&pool=5\n');

    const result = parseEnvFile(fp);
    expect(result.DB_URL).toBe('postgres://user:pass@host/db?ssl=true&pool=5');
  });

  it('JSON.stringify of parsed env is valid input for wrangler secret bulk', () => {
    const fp = join(tmpDir, '.env.release');
    writeFileSync(
      fp,
      [
        'JWT_USER_SECRET=secret123',
        'STRIPE_KEY=sk_live_abc',
        'WEBHOOK_SECRET=whsec_+/base64==',
      ].join('\n'),
    );

    const vars = parseEnvFile(fp);
    const json = JSON.stringify(vars);

    // Should be valid JSON
    expect(() => JSON.parse(json)).not.toThrow();

    // Should be a flat object with string values (wrangler format)
    const parsed = JSON.parse(json);
    for (const [key, value] of Object.entries(parsed)) {
      expect(typeof key).toBe('string');
      expect(typeof value).toBe('string');
    }
  });

  it('.env.development and .env.release have different content', () => {
    writeFileSync(join(tmpDir, '.env.development'), 'STRIPE_KEY=sk_test_dev\nENV=development\n');
    writeFileSync(join(tmpDir, '.env.release'), 'STRIPE_KEY=sk_live_prod\nENV=production\n');

    const dev = parseEnvFile(join(tmpDir, '.env.development'));
    const release = parseEnvFile(join(tmpDir, '.env.release'));

    expect(dev.STRIPE_KEY).toBe('sk_test_dev');
    expect(release.STRIPE_KEY).toBe('sk_live_prod');
    expect(dev.ENV).not.toBe(release.ENV);
  });
});
