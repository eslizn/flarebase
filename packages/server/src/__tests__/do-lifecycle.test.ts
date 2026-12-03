import { describe, it, expect, vi } from 'vitest';
import { parseConfig, setConfig } from '../lib/runtime-config.js';
import type { FlareBaseConfig } from '@flarebase/shared';

describe('parseConfig', () => {
  async function loadFreshRuntimeConfig() {
    vi.resetModules();
    return import('../lib/runtime-config.js');
  }

  it('fresh module returns empty object when no env or singleton', async () => {
    const fresh = await loadFreshRuntimeConfig();
    expect(fresh.parseConfig({})).toEqual({});
  });

  it('fresh module ignores ad-hoc runtime input', async () => {
    const fresh = await loadFreshRuntimeConfig();
    expect(fresh.parseConfig({ arbitrary: true })).toEqual({});
  });

  it('fresh module returns empty object on invalid-looking runtime input', async () => {
    const fresh = await loadFreshRuntimeConfig();
    expect(fresh.parseConfig({ arbitrary: '{ bad json }' })).toEqual({});
  });

  it('fresh module returns empty object when runtime input is undefined', async () => {
    const fresh = await loadFreshRuntimeConfig();
    expect(fresh.parseConfig({ arbitrary: undefined })).toEqual({});
  });

  it('fresh module reads FLAREBASE_CONFIG from request env', async () => {
    const fresh = await loadFreshRuntimeConfig();
    expect(fresh.parseConfig({
      FLAREBASE_CONFIG: JSON.stringify({
        database: { tables: { posts: {} } },
      }),
    })).toEqual({
      database: { tables: { posts: {} } },
    });
  });
});

describe('setConfig', () => {
  it('injects config into singleton', () => {
    const cfg: FlareBaseConfig = { database: { tables: { posts: {} } } };
    setConfig(cfg);
    const result = parseConfig({});
    // After setConfig, singleton takes priority
    expect(result).toBe(cfg);
    // Reset for other tests
    setConfig({} as FlareBaseConfig);
  });

  it('request FLAREBASE_CONFIG overrides singleton when present', () => {
    setConfig({ database: { tables: { posts: {} } } } as FlareBaseConfig);
    expect(parseConfig({
      FLAREBASE_CONFIG: JSON.stringify({
        database: { tables: { comments: {} } },
      }),
    })).toEqual({
      database: { tables: { comments: {} } },
    });
    setConfig({} as FlareBaseConfig);
  });
});
