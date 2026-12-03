import { describe, expect, it } from 'vitest';
import { CURRENT_PLUGIN_API_VERSION, defineConfig, materializeConfig, resolveDatabaseTables, type FlareBaseConfig } from '@flarebase/shared';

describe('primary database configuration', () => {
  it.each([undefined, 'do', 'd1', 'neon', 'postgres', 'other'])(
    'does not interpret a retired DB block with provider %s',
    (provider) => {
      const old = { databases: { shared: { provider, tables: { posts: {} } } } } as FlareBaseConfig;
      expect(() => materializeConfig(old)).toThrow(/config.databases has been removed/);
      expect(() => resolveDatabaseTables(old)).toThrow(/config.databases has been removed/);
    },
  );

  it.each(['provider', 'connectionString', 'instance', 'access', 'admin'] as const)(
    'rejects the retired %s selector on the primary database object',
    (selector) => {
      const config = { database: { tables: {}, [selector]: 'obsolete' } };
      expect(() => defineConfig(config)).toThrow(/database must be an object containing only tables/);
    },
  );

  it('keeps SQLite migrations, including the configured SQL and version', () => {
    const migration = { version: 2, description: 'Add body', up: 'ALTER TABLE posts ADD COLUMN body TEXT' };
    const config = defineConfig({ database: { tables: { posts: { migrations: [migration] } } } });
    expect(resolveDatabaseTables(config).posts?.migrations).toEqual([migration]);
  });
});

describe('defineConfig — plugin table storage', () => {
  const plugin = {
    name: 'test-plugin',
    pluginApiVersion: CURRENT_PLUGIN_API_VERSION,
    tables: { events: {} },
    config: {},
  };

  it.each([{ dbBlock: 'shared' }, { provider: 'neon' }, { provider: undefined }])(
    'rejects retired plugin storage selectors (%o)',
    (retired) => {
      expect(() => defineConfig({ plugins: [{ ...plugin, ...retired }] }))
        .toThrow(/dbBlock and provider have been removed/);
    },
  );

  it('does not merge plugin tables into a namespace layout', () => {
    expect(() => defineConfig({ databases: { shared: { tables: {} } }, plugins: [plugin] } as FlareBaseConfig))
      .toThrow(/config.databases has been removed/);
  });
});
