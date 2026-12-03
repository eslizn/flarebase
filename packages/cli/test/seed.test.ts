/**
 * Tests for CLI seed command — seed file validation, format checks, URL handling.
 */
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveTsxCommand } from '../src/lib/node-tools.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const tsx = resolveTsxCommand();

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-seed-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ======================================================================
// 1. Seed file validation
// ======================================================================

describe('Seed file validation', () => {
  it('detects missing seed file', () => {
    const seedPath = resolve(tmpDir, 'flarebase.seed.json');
    expect(existsSync(seedPath)).toBe(false);
  });

  it('detects valid seed file exists', () => {
    const seedPath = join(tmpDir, 'flarebase.seed.json');
    writeFileSync(seedPath, JSON.stringify({ posts: [] }));
    expect(existsSync(seedPath)).toBe(true);
  });

  it('parses valid JSON seed file', () => {
    const seedData = {
      posts: [
        { title: 'Hello', content: 'World' },
        { title: 'Second', content: 'Post' },
      ],
      comments: [{ body: 'Nice post!' }],
    };

    const seedPath = join(tmpDir, 'flarebase.seed.json');
    writeFileSync(seedPath, JSON.stringify(seedData));

    const parsed = JSON.parse(readFileSync(seedPath, 'utf-8'));
    expect(parsed.posts).toHaveLength(2);
    expect(parsed.comments).toHaveLength(1);
  });

  it('throws on invalid JSON', () => {
    const seedPath = join(tmpDir, 'flarebase.seed.json');
    writeFileSync(seedPath, '{invalid json content');

    expect(() => JSON.parse(readFileSync(seedPath, 'utf-8'))).toThrow();
  });
});

// ======================================================================
// 2. Seed data format validation
// ======================================================================

describe('Seed data format', () => {
  it('valid format: object with table keys → arrays', () => {
    const seed = {
      posts: [{ title: 'Hello' }],
      comments: [{ body: 'Nice!' }],
    };

    for (const [key, value] of Object.entries(seed)) {
      expect(typeof key).toBe('string');
      expect(Array.isArray(value)).toBe(true);
    }
  });

  it('detects non-array values', () => {
    const seed: Record<string, unknown> = {
      posts: [{ title: 'Hello' }],
      comments: 'not an array',
    };

    expect(Array.isArray(seed.posts)).toBe(true);
    expect(Array.isArray(seed.comments)).toBe(false);
  });

  it('handles empty tables', () => {
    const seed = { posts: [], comments: [] };
    expect(seed.posts).toHaveLength(0);
    expect(seed.comments).toHaveLength(0);
  });

  it('handles empty object (no tables)', () => {
    const seed = {};
    expect(Object.keys(seed)).toHaveLength(0);
  });

  it('handles records with various field types', () => {
    const seed = {
      posts: [
        {
          title: 'Hello',
          views: 42,
          published: true,
          metadata: { tags: ['a', 'b'] },
          createdAt: '2024-01-01T00:00:00Z',
        },
      ],
    };

    const record = seed.posts[0];
    expect(typeof record.title).toBe('string');
    expect(typeof record.views).toBe('number');
    expect(typeof record.published).toBe('boolean');
    expect(typeof record.metadata).toBe('object');
    expect(typeof record.createdAt).toBe('string');
  });

  it('handles unicode data in seed records', () => {
    const seed = {
      posts: [{ title: '한글 제목', content: '日本語の内容 🎉' }],
    };

    const json = JSON.stringify(seed);
    const parsed = JSON.parse(json);
    expect(parsed.posts[0].title).toBe('한글 제목');
    expect(parsed.posts[0].content).toBe('日本語の内容 🎉');
  });
});

// ======================================================================
// 3. URL handling
// ======================================================================

describe('URL handling', () => {
  it('strips trailing slash from base URL', () => {
    const url = 'http://localhost:8787/';
    expect(url.replace(/\/$/, '')).toBe('http://localhost:8787');
  });

  it('preserves URL without trailing slash', () => {
    const url = 'http://localhost:8787';
    expect(url.replace(/\/$/, '')).toBe('http://localhost:8787');
  });

  it('constructs health check URL correctly', () => {
    const baseUrl = 'http://localhost:8787';
    expect(`${baseUrl}/api/health`).toBe('http://localhost:8787/api/health');
  });

});

// ======================================================================
// 4. Service Key header
// ======================================================================

describe('Service Key header', () => {
  it('includes Service Key header when provided', () => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const serviceKey = 'sk_test_key';
    if (serviceKey) {
      headers['X-FlareBase-Service-Key'] = serviceKey;
    }
    expect(headers['X-FlareBase-Service-Key']).toBe('sk_test_key');
  });

  it('does not include Service Key header when not provided', () => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const serviceKey: string | undefined = undefined;
    if (serviceKey) {
      headers['X-FlareBase-Service-Key'] = serviceKey;
    }
    expect(headers['X-FlareBase-Service-Key']).toBeUndefined();
  });
});

// ======================================================================
// 5. Custom seed file path
// ======================================================================

describe('Custom seed file path', () => {
  it('resolves default seed file path', () => {
    const cwd = tmpDir;
    const file = 'flarebase.seed.json';
    const seedPath = resolve(cwd, file);
    expect(seedPath).toBe(join(tmpDir, 'flarebase.seed.json'));
  });

  it('resolves custom seed file path', () => {
    const cwd = tmpDir;
    const file = 'data/my-seed.json';
    const seedPath = resolve(cwd, file);
    expect(seedPath).toBe(join(tmpDir, 'data', 'my-seed.json'));
  });

  it('resolves absolute seed file path', () => {
    const seedPath = resolve(tmpDir, '/absolute/path/seed.json');
    expect(seedPath).toBe(resolve(parse(tmpDir).root, 'absolute/path/seed.json'));
  });
});

describe('seed command against a loopback primary-table server', () => {
  const serviceKey = 'test-service-key';
  type Call = { method?: string; path: string; serviceKey: string | string[] | undefined; body: unknown };

  async function run(args: string[], listing = { items: [{ id: 'old' }], total: 1 }, deleteStatus = 200) {
    writeFileSync(join(tmpDir, 'flarebase.seed.json'), JSON.stringify({ posts: [{ title: 'fixture' }] }));
    const calls: Call[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown : null;
      const url = new URL(req.url ?? '/', 'http://localhost');
      calls.push({ method: req.method, path: url.pathname + url.search, body, serviceKey: req.headers['x-flarebase-service-key'] });

      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/api/health') return res.end('{}');
      if (url.pathname === '/api/db/tables/posts' && req.method === 'GET') return res.end(JSON.stringify(listing));
      if (url.pathname === '/api/db/tables/posts/batch') {
        res.statusCode = deleteStatus;
        return res.end(JSON.stringify(deleteStatus === 200 ? { deleted: 1 } : { code: deleteStatus }));
      }
      if (url.pathname === '/api/db/tables/posts' && req.method === 'POST') {
        res.statusCode = 201;
        return res.end('{}');
      }
      res.statusCode = 404;
      res.end('{"code":404}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('A loopback port is required for this fixture.');
      const options = ['--json', 'seed', '--url', `http://127.0.0.1:${address.port}`, '--service-key', serviceKey, ...args];
      const result = await exec(tsx.command, [...tsx.argsPrefix, entry, ...options], {
        cwd: tmpDir, timeout: 15_000, ...(tsx.command.endsWith('.cmd') ? { shell: true } : {}),
      }).then(result => ({ ...result, code: 0 }), (error: { stdout: string; stderr: string; code: number }) => error);
      return { ...result, calls };
    } finally {
      await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
    }
  }

  it('posts to the flat table path and omits legacy selectors from JSON', async () => {
    const result = await run([]);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.calls).toEqual([
      { method: 'GET', path: '/api/health', body: null, serviceKey: undefined },
      { method: 'POST', path: '/api/db/tables/posts', body: { title: 'fixture' }, serviceKey },
    ]);
    const summary = JSON.parse(result.stdout);
    expect(summary).toMatchObject({ status: 'success', created: 1, failed: 0 });
    expect(summary).not.toHaveProperty('namespace');
    expect(summary).not.toHaveProperty('instanceId');
  });

  it('uses one atomic delete batch with the visible IDs before inserting', async () => {
    const result = await run(['--reset']);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.calls.slice(1)).toEqual([
      { method: 'GET', path: '/api/db/tables/posts?limit=100&fields=id&includeTotal=true', body: null, serviceKey },
      { method: 'POST', path: '/api/db/tables/posts/batch', body: { deletes: ['old'] }, serviceKey },
      { method: 'POST', path: '/api/db/tables/posts', body: { title: 'fixture' }, serviceKey },
    ]);
  });

  it('does not delete or insert when the table exceeds the atomic reset bound', async () => {
    const result = await run(['--reset'], { items: [{ id: 'old' }], total: 101 });
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain('up to 100');
    expect(result.calls.map(call => call.method)).toEqual(['GET', 'GET']);
  });

  it('does not insert after a rejected delete batch', async () => {
    const result = await run(['--reset'], undefined, 403);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain('atomic reset was rejected');
    expect(result.calls.map(call => call.path.split('?')[0])).toEqual([
      '/api/health', '/api/db/tables/posts', '/api/db/tables/posts/batch',
    ]);
  });

  it('rejects a retired namespace flag and local config before making requests', async () => {
    const flag = await run(['--namespace', 'shared']);
    expect(flag.code).toBe(1);
    expect(flag.calls).toEqual([]);
    writeFileSync(join(tmpDir, 'flarebase.config.ts'), 'export default { databases: { shared: {} } };');
    const config = await run([]);
    expect(config.code).toBe(1);
    expect(config.stdout + config.stderr).toContain('config.databases has been removed');
    expect(config.calls).toEqual([]);
  });
});
