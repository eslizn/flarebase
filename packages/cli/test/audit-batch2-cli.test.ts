import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockContext } from '../../plugins/core/src/index.js';
import { resolveRateLimitBindings } from '../src/lib/rate-limit-bindings.js';
import { extractWorkerUrlFromWranglerDeployOutput } from '../src/commands/deploy.js';
import { upsertEnvFile, upsertEnvValue } from '../src/lib/local-secrets.js';
import { assertHttpUrl, fetchWithTimeout } from '../src/lib/fetch-with-timeout.js';
import { generateTypes } from '../src/commands/typegen.js';
import { generateTempWranglerToml } from '../src/lib/deploy-shared.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flarebase-batch2-cli-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Batch 2 plugin-core and CLI audit fixes', () => {
  it('preserves falsy JSON bodies, immutable createdAt, and rejects negative limit in createMockContext', async () => {
    for (const body of [0, false, '', null]) {
      const ctx = createMockContext({ body });
      expect(ctx.request.headers.get('content-type')).toContain('application/json');
      await expect(ctx.request.json()).resolves.toEqual(body);
    }

    const ctx = createMockContext();
    expect(typeof ctx.waitUntil).toBe('function');
    const inserted = await ctx.admin.table('items').insert({ id: 'a1', title: 'hi' });
    const updated = await ctx.admin.table('items').update('a1', { createdAt: '1999-01-01T00:00:00.000Z', title: 'bye' });
    expect(updated.createdAt).toBe(inserted.createdAt);
    expect(updated.title).toBe('bye');
    expect(() => ctx.admin.table('items').limit(-1)).toThrow(RangeError);
  });

  it('rejects invalid rate-limit namespaceId and escapes TOML strings', () => {
    expect(() => resolveRateLimitBindings({
      rateLimiting: {
        global: { binding: { namespaceId: '1001"\n[evil]\nx = "1' } },
      },
    })).toThrow(/Invalid rate-limit namespaceId/i);

    const dir = makeTmpDir();
    const wranglerPath = join(dir, 'wrangler.toml');
    writeFileSync(wranglerPath, 'name = "app"\n', 'utf-8');
    const tempToml = generateTempWranglerToml(wranglerPath, {
      bindings: [{
        type: 'kv_namespace',
        name: 'my-kv',
        binding: 'MY_KV',
        id: 'abc"def\n[injected]',
      }],
    });
    expect(tempToml).not.toBeNull();
    const content = readFileSync(tempToml!, 'utf-8');
    expect(content).toContain('id = "abc\\"def\\n[injected]"');
    expect(existsSync(tempToml!)).toBe(true);
  });

  it('strips ANSI escapes when extracting Worker URL from deploy output', () => {
    const out = 'Deployed \u001b[32mhttps://my-app.example.workers.dev\u001b[0m';
    expect(extractWorkerUrlFromWranglerDeployOutput(out)).toBe('https://my-app.example.workers.dev');
  });

  it('strips CRLF and rejects newline/key injection in local-secrets', () => {
    const dir = makeTmpDir();
    const envPath = join(dir, '.env.local');
    writeFileSync(envPath, 'FOO=1\r\nBAR=2\r\n', 'utf-8');
    upsertEnvFile(envPath, { FOO: '10' }, '# env');
    expect(readFileSync(envPath, 'utf-8')).toBe('FOO=10\nBAR=2\n');

    expect(() => upsertEnvValue(envPath, 'BAD KEY', 'v', '# env')).toThrow(/Invalid environment variable key/i);
    expect(() => upsertEnvValue(envPath, 'OK', 'line1\nEVIL=1', '# env')).toThrow(/must not contain newline/i);
    expect(() => upsertEnvFile(envPath, { OK: 'line1\rEVIL=1' }, '# env')).toThrow(/must not contain newline/i);
  });

  it('validates HTTP URLs and composes caller AbortSignal in fetchWithTimeout', async () => {
    expect(() => assertHttpUrl('file:///etc/passwd')).toThrow(/Unsupported URL protocol/i);
    expect(() => assertHttpUrl('not-a-url')).toThrow(/Invalid URL/i);
    expect(assertHttpUrl('https://example.com/api')).toBe('https://example.com/api');

    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      return Promise.reject(init?.signal?.reason ?? new Error('aborted'));
    }));
    await expect(fetchWithTimeout('https://example.com', { signal: controller.signal }, 5000))
      .rejects.toThrow(/caller cancelled/);
  });

  it('sanitizes line comments in typegen output', () => {
    const dir = makeTmpDir();
    mkdirSync(dir, { recursive: true });
    const output = generateTypes({
      database: {
        tables: {
          posts: {
            schema: {
              authorId: { type: 'string', references: 'users\nexport const pwn = 1;' },
              status: { type: 'string', enum: ['ok\nexport const x = 1;'] },
            },
          },
        },
      },
    } as Parameters<typeof generateTypes>[0]);
    expect(output).not.toContain('\nexport const pwn = 1;');
    expect(output).not.toContain('\nexport const x = 1;');
  });
});
