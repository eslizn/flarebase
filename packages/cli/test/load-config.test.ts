// Full config evaluation must preserve the primary catalog or report an error.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfigSafe } from '../src/lib/load-config.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-loadcfg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ======================================================================
// 1. Parses a valid primary database config
// ======================================================================

describe('loadConfigSafe — primary catalog', () => {
  it('parses config with a primary catalog containing tables', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  database: {
    tables: {
      users: {
        schema: {
          name: { type: 'string', required: true },
          email: { type: 'string' },
        },
      },
      posts: {
        schema: {
          title: { type: 'string' },
          body: { type: 'text' },
        },
      },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result).toMatchObject({ database: { tables: {
      users: { schema: { name: { type: 'string', required: true }, email: { type: 'string' } } },
      posts: { schema: { title: { type: 'string' }, body: { type: 'text' } } },
    } } });
    expect(result).not.toHaveProperty('databases');
  });

  it('loads typed config files that import @flarebase/shared', () => {
    const configDir = join(tmpDir, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'rate-limits.ts'),
      `
export const rateLimiting = {
  global: {
    requests: 42,
    windowSec: 60,
  },
};
`,
      'utf-8',
    );

    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
import { defineConfig } from '@flarebase/shared';
import { rateLimiting } from './config/rate-limits';

export default defineConfig({
  release: true,
  rateLimiting,
  cors: {
    origin: ['http://localhost:5174'],
  },
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string', required: true },
        },
      },
    },
  },
});
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result.database).toBeDefined();
    expect(result.release).toBe(true);
    expect(result.cors).toEqual({ origin: ['http://localhost:5174'] });
    expect(result.rateLimiting).toEqual({
      global: {
        requests: 42,
        windowSec: 60,
      },
    });
  });
});

// ======================================================================
// 2. Does not materialize flat top-level table configs
// ======================================================================

describe('loadConfigSafe — flat top-level tables', () => {
  it('does not materialize top-level tables into databases', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  todos: {
    schema: {
      title: { type: 'string' },
      done: { type: 'boolean' },
    },
  },
  projects: {
    schema: {
      name: { type: 'string' },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result).not.toHaveProperty('databases');
    expect(result).not.toHaveProperty('collections');

    expect(result).not.toHaveProperty('database');
    expect(result).toMatchObject({ todos: { schema: {} }, projects: { schema: {} } });
  });
});

// ======================================================================
// 3. Throws on non-existent file
// ======================================================================

describe('loadConfigSafe — error handling', () => {
  it('throws when config file does not exist', () => {
    const missingFile = join(tmpDir, 'does-not-exist.config.ts');

    expect(() => loadConfigSafe(missingFile, tmpDir)).toThrow();
  });

  it('never falls back to incomplete schema data when execution fails', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
const crash = () => {
  throw new Error('boom');
};

crash();

export default {
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string' },
        },
      },
    },
  },
};
`,
      'utf-8',
    );

    expect(() => loadConfigSafe(configFile, tmpDir)).toThrow(
      /Failed to fully evaluate flarebase\.config\.ts.*boom/,
    );
  });
});

// ======================================================================
// 4. Returns empty result for config with no tables
// ======================================================================

describe('loadConfigSafe — empty config', () => {
  it('returns an object with no primary catalog for a config without tables', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  projectName: 'my-app',
  region: 'us-east-1',
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result).not.toHaveProperty('database');
    expect(result).not.toHaveProperty('databases');
    expect(result).not.toHaveProperty('collections');
    expect(typeof result).toBe('object');
    expect(result).not.toBeNull();
  });
});

// ======================================================================
// 5. Handles several business tables in the same database
// ======================================================================

describe('loadConfigSafe — multiple tables', () => {
  it('parses config with several tables in the primary catalog', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  database: {
    tables: {
      accounts: {
        schema: {
          username: { type: 'string' },
        },
      },
      events: {
        schema: {
          name: { type: 'string' },
          payload: { type: 'json' },
        },
      },
      sessions: {
        schema: {
          token: { type: 'string' },
        },
      },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result).toMatchObject({ database: { tables: { accounts: {}, events: {}, sessions: {} } } });
    expect(result).not.toHaveProperty('databases');
  });
});

// ======================================================================
// 6. Evaluated table schema
// ======================================================================

describe('loadConfigSafe — evaluated schema', () => {
  it('does not invent a catalog for flat top-level fields', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  users: {
    schema: {
      name: { type: 'string', required: true },
      age: { type: 'number' },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result).not.toHaveProperty('collections');
    expect(result).not.toHaveProperty('databases');
  });

  it('loads schema fields from the primary catalog', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  database: {
    tables: {
      users: {
        schema: {
          name: { type: 'string', required: true },
          email: { type: 'string' },
        },
      },
      posts: {
        schema: {
          title: { type: 'string' },
          body: { type: 'text' },
          authorId: { type: 'string', references: 'users' },
        },
      },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);

    expect(result).toHaveProperty('database');
    const database = result.database as { tables: Record<string, { schema: Record<string, unknown> }> };
    const tables = database.tables;

    // users table
    expect(tables.users.schema).toHaveProperty('name');
    expect(tables.users.schema).toHaveProperty('email');
    expect((tables.users.schema.name as { type: string; required: boolean }).required).toBe(true);

    // posts table — all 3 fields must be present
    expect(tables.posts.schema).toHaveProperty('title');
    expect(tables.posts.schema).toHaveProperty('body');
    expect(tables.posts.schema).toHaveProperty('authorId');
    expect((tables.posts.schema.authorId as { references: string }).references).toBe('users');
  });

  it('handles schema with many fields (not just the first one)', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  database: {
    tables: {
      products: {
        schema: {
          name: { type: 'string', required: true },
          price: { type: 'number', required: true },
          description: { type: 'text' },
          sku: { type: 'string' },
          active: { type: 'boolean' },
        },
      },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);
    const database = result.database as { tables: Record<string, { schema: Record<string, unknown> }> };
    const schema = database.tables.products.schema;

    expect(Object.keys(schema)).toHaveLength(5);
    expect(schema).toHaveProperty('name');
    expect(schema).toHaveProperty('price');
    expect(schema).toHaveProperty('description');
    expect(schema).toHaveProperty('sku');
    expect(schema).toHaveProperty('active');
  });

  it('parses database blocks where access config appears before tables', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
export default {
  database: {
    tables: {
      profiles: {
        schema: {
          displayName: { type: 'string', required: true },
        },
      },
      serverMessages: {
        schema: {
          channelId: { type: 'string', required: true },
          content: { type: 'text', required: true },
        },
      },
    },
  },
};
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);
    const database = result.database as { tables: Record<string, { schema: Record<string, unknown> }> };

    expect(database.tables).toHaveProperty('profiles');
    expect(database.tables).toHaveProperty('serverMessages');
    expect(database.tables.serverMessages.schema).toHaveProperty('channelId');
    expect(database.tables.serverMessages.schema).toHaveProperty('content');
  });

  it('evaluates flarebase.config.ts with static cloudflare:* imports inside inline actors', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
import { connect } from 'cloudflare:sockets';
import { defineActor, defineConfig } from '@flarebase/shared';

export default defineConfig({
  actors: {
    'tcp-proxy': defineActor<{ open?: boolean }>({
      concurrency: 'serial',
      async onCall(ctx, method) {
        if (method === 'dial') {
          return connect({ hostname: 'example.com', port: 443 });
        }
        return { key: ctx.key };
      },
      async onAlarm(ctx) {
        await ctx.storage.delete('idle');
      },
    }),
  },
});
`,
      'utf-8',
    );

    const result = loadConfigSafe(configFile, tmpDir);
    const actors = result.actors as Record<string, Record<string, unknown>>;
    expect(actors).toHaveProperty('tcp-proxy');
    expect(actors['tcp-proxy'].concurrency).toBe('serial');
    expect(actors['tcp-proxy'].onCall).toBe('__FLAREBASE_FUNCTION__');
    expect(actors['tcp-proxy'].onAlarm).toBe('__FLAREBASE_FUNCTION__');
  });

  it('exposes only minimal OS bootstrap env vars alongside explicit env when evaluating config', () => {
    const configFile = join(tmpDir, 'flarebase.config.ts');
    writeFileSync(
      configFile,
      `
import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  baseUrl: process.env.ALLOWED_BASE_URL ?? 'https://missing.example',
  appName: process.env.HOST_SECRET_SHOULD_NOT_LEAK ?? 'isolated',
});
`,
      'utf-8',
    );

    const prevSecret = process.env.HOST_SECRET_SHOULD_NOT_LEAK;
    process.env.HOST_SECRET_SHOULD_NOT_LEAK = 'top-secret-token';
    try {
      const result = loadConfigSafe(configFile, tmpDir, {
        env: { ALLOWED_BASE_URL: 'https://explicit.example' },
      });
      expect(result.baseUrl).toBe('https://explicit.example');
      expect(result.appName).toBe('isolated');
    } finally {
      if (prevSecret === undefined) {
        delete process.env.HOST_SECRET_SHOULD_NOT_LEAK;
      } else {
        process.env.HOST_SECRET_SHOULD_NOT_LEAK = prevSecret;
      }
    }
  });
});
