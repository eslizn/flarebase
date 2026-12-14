/**
 * Tests for CLI migration command — getMaxMigrationVersion, resolveConfigPath.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTsxCommand } from '../src/lib/node-tools.js';
import { loadConfigSafe } from '../src/lib/load-config.js';
import { tmpdir } from 'node:os';
import { _internals } from '../src/commands/migration.js';

const { getMaxMigrationVersion, resolveConfigPath, generateMigrationSnippet } = _internals;

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-migration-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ======================================================================
// 1. getMaxMigrationVersion
// ======================================================================

describe('getMaxMigrationVersion', () => {
  it('extracts max version from config with migrations', () => {
    const configContent = `
export default {
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string', required: true },
        },
        migrations: [
          { version: 2, description: 'add slug', up: 'ALTER TABLE posts ADD COLUMN slug TEXT' },
          { version: 3, description: 'add views', up: 'ALTER TABLE posts ADD COLUMN views REAL DEFAULT 0' },
        ],
      },
    },
  },
};
`;
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, configContent);

    expect(getMaxMigrationVersion(configPath, 'posts')).toBe(3);
  });

  it('starts existing tables at baseline 1 without borrowing a sibling migration', () => {
    const configContent = `
export default {
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string' },
        },
      },
      siblings: { migrations: [{version: 9, description:'example', up:'SELECT 1'}] },
    },
  },
};
`;
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, configContent);

    expect(getMaxMigrationVersion(configPath, 'posts')).toBe(1);
  });

  it('rejects an unknown table', () => {
    const configContent = `
export default {
  database: {
    tables: {
      posts: {
        schema: {},
      },
    },
  },
};
`;
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, configContent);

    expect(() => getMaxMigrationVersion(configPath, 'nonexistent')).toThrow(/unknown business table/i);
  });

  it('handles single migration (version 2)', () => {
    const configContent = `
export default {
  database: {
    tables: {
      tasks: {
        schema: { title: { type: 'string' } },
        migrations: [
          { version: 2, description: 'add priority', up: 'ALTER TABLE tasks ADD COLUMN priority INTEGER DEFAULT 0' },
        ],
      },
    },
  },
};
`;
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, configContent);

    expect(getMaxMigrationVersion(configPath, 'tasks')).toBe(2);
  });

  it('finds max from non-sequential versions', () => {
    const configContent = `
export default {
  database: {
    tables: {
      items: {
        schema: {},
        migrations: [
          { version: 2, description: 'v2', up: '' },
          { version: 5, description: 'v5', up: '' },
          { version: 3, description: 'v3', up: '' },
        ],
      },
    },
  },
};
`;
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, configContent);

    expect(getMaxMigrationVersion(configPath, 'items')).toBe(5);
  });
});

// ======================================================================
// 2. resolveConfigPath
// ======================================================================

describe('resolveConfigPath', () => {
  it('finds flarebase.config.ts', () => {
    writeFileSync(join(tmpDir, 'flarebase.config.ts'), 'export default {}');
    expect(resolveConfigPath(tmpDir)).toBe(join(tmpDir, 'flarebase.config.ts'));
  });

  it('finds flarebase.config.js when .ts not present', () => {
    writeFileSync(join(tmpDir, 'flarebase.config.js'), 'module.exports = {}');
    expect(resolveConfigPath(tmpDir)).toBe(join(tmpDir, 'flarebase.config.js'));
  });

  it('prefers .ts over .js when both exist', () => {
    writeFileSync(join(tmpDir, 'flarebase.config.ts'), 'export default {}');
    writeFileSync(join(tmpDir, 'flarebase.config.js'), 'module.exports = {}');
    expect(resolveConfigPath(tmpDir)).toBe(join(tmpDir, 'flarebase.config.ts'));
  });

  it('returns null when neither file exists', () => {
    expect(resolveConfigPath(tmpDir)).toBeNull();
  });

  it('returns null for empty directory', () => {
    const emptyDir = join(tmpDir, 'empty');
    mkdirSync(emptyDir);
    expect(resolveConfigPath(emptyDir)).toBeNull();
  });
});

// ======================================================================
// 3. generateMigrationSnippet (migration create skeleton)
// ======================================================================

describe('generateMigrationSnippet', () => {
  it('generates snippet with correct version and table name', () => {
    const snippet = generateMigrationSnippet(3, 'add-slug', 'posts');
    expect(snippet).toContain('version: 3');
    expect(snippet).toContain('add-slug');
    expect(snippet).toContain('ALTER TABLE posts ADD COLUMN');
  });

  it('generates generic snippet without table name', () => {
    const snippet = generateMigrationSnippet(2, 'initial-migration');
    expect(snippet).toContain('version: 2');
    expect(snippet).toContain('initial-migration');
    expect(snippet).toContain('ALTER TABLE your_table ADD COLUMN');
  });

  it('round-trips the migration description through the generated config', () => {
    const description = "add 'status' field to C:\\reports\nnext line";
    const snippet = generateMigrationSnippet(2, description, 'posts');
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, `export default { migrations: [${snippet}] };`);
    expect(loadConfigSafe(configPath, tmpDir)).toMatchObject({
      migrations: [{ version: 2, description }],
    });
  });

  it('auto-calculates next version from config', () => {
    const configContent = `
export default {
  database: {
    tables: {
      posts: {
        schema: {},
        migrations: [
          { version: 2, description: 'v2', up: '' },
          { version: 3, description: 'v3', up: '' },
        ],
      },
    },
  },
};
`;
    const configPath = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(configPath, configContent);

    const maxVersion = getMaxMigrationVersion(configPath, 'posts');
    const nextVersion = maxVersion + 1;
    const snippet = generateMigrationSnippet(nextVersion, 'add-views', 'posts');
    expect(snippet).toContain('version: 4');
  });
});

describe('migration create output', () => {
  function runCreate(...args: string[]) {
    writeFileSync(join(tmpDir, 'flarebase.config.ts'), 'export default { database: { tables: { posts: { schema: {} } } } }');
    const tsx = resolveTsxCommand();
    return spawnSync(tsx.command, [
      ...tsx.argsPrefix, fileURLToPath(new URL('../src/index.ts', import.meta.url)),
      '--non-interactive', 'migration', 'create', 'add column', ...args,
    ], {
      cwd: tmpDir, encoding: 'utf8', env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir },
      ...(/\.cmd$/i.test(tsx.command) ? { shell: true as const } : {}),
    });
  }

  it.each([{ args: [] }, { args: ['--table', 'posts'] }])('emits one JSON result with arguments $args', ({ args }) => {
    const result = runCreate('--json', ...args);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'success', version: 2, table: args[1] ?? null });
  });

  it('prints only the snippet in quiet mode', () => {
    const result = runCreate('--quiet', '--table', 'posts');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trimEnd()).toBe(generateMigrationSnippet(2, 'add column', 'posts'));
  });

  it('returns a structured error for an unknown table in JSON mode', () => {
    const result = runCreate('--json', '--table', 'missing');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'error', code: 'migration_table_not_found' });
  });
});
