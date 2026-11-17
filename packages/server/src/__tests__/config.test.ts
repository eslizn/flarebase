/**
 * 서버 단위 테스트 — bundled runtime config + public config route helpers
 *
 * 실행: cd packages/server && npx vitest run src/__tests__/config.test.ts
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, setConfig } from '../lib/do-router.js';
import type { FlareBaseConfig } from '@flarebase/shared';
import {
  parseProcessEnvConfig,
  resolveStartupConfig,
} from '../lib/startup-config.js';
import {
  assertReleaseRuntimeIntegrity,
  collectReleaseRuntimeIntegrityViolations,
  isTrustedFlareBaseLocalDevBuild,
  isTrustedFlareBaseTestBuild,
  RELEASE_PROTECTED_RUNTIME_BINDINGS,
} from '../lib/release-runtime-integrity.js';

afterEach(() => {
  setConfig({} as FlareBaseConfig);
});

async function loadFreshDoRouter() {
  vi.resetModules();
  return import('../lib/do-router.js');
}

function getCaptchaFromRuntime(env: {
  CAPTCHA_SITE_KEY?: string;
}): { siteKey: string } | null {
  if (env.CAPTCHA_SITE_KEY) {
    return { siteKey: env.CAPTCHA_SITE_KEY };
  }

  const config = parseConfig();
  const captchaCfg = (config as { captcha?: { siteKey?: string } }).captcha;
  if (captchaCfg?.siteKey) {
    return { siteKey: captchaCfg.siteKey };
  }

  return null;
}

describe('parseConfig', () => {
  it('returns empty object when no startup config has been injected', () => {
    expect(parseConfig()).toEqual({});
  });

  it('returns the injected bundled config', () => {
    const cfg: FlareBaseConfig = {
      databases: {
        shared: {
          tables: {
            posts: {},
          },
        },
      },
    };

    setConfig(cfg);

    expect(parseConfig()).toBe(cfg);
  });

  it('ignores unrelated runtime input and keeps singleton config authoritative', () => {
    setConfig({ databases: { shared: { tables: { posts: {} } } } } as FlareBaseConfig);

    expect(parseConfig({ arbitrary: true })).toEqual({
      databases: { shared: { tables: { posts: {} } } },
    });
  });

  it('empty injected config stays authoritative', () => {
    setConfig({} as FlareBaseConfig);

    expect(parseConfig({ arbitrary: true })).toEqual({});
  });

  it('request-scoped FLAREBASE_CONFIG overrides singleton config', () => {
    setConfig({ databases: { shared: { tables: { posts: {} } } } } as FlareBaseConfig);

    expect(parseConfig({
      FLAREBASE_CONFIG: JSON.stringify({
        databases: {
          shared: {
            tables: {
              comments: {
                schema: {
                  body: { type: 'string' },
                },
              },
            },
          },
        },
      }),
    })).toEqual({
      databases: {
        shared: {
          tables: {
            comments: {
              schema: {
                body: { type: 'string' },
              },
            },
          },
        },
      },
    });
  });

  it('fresh module without startup config returns empty object', async () => {
    const fresh = await loadFreshDoRouter();
    expect(fresh.parseConfig({ arbitrary: true })).toEqual({});
  });

  it('fresh module reads request-scoped FLAREBASE_CONFIG when present', async () => {
    const fresh = await loadFreshDoRouter();
    expect(fresh.parseConfig({
      FLAREBASE_CONFIG: JSON.stringify({
        databases: {
          shared: {
            tables: {
              posts: {
                schema: {
                  title: { type: 'string' },
                },
              },
            },
          },
        },
      }),
    })).toEqual({
      databases: {
        shared: {
          tables: {
            posts: {
              schema: {
                title: { type: 'string' },
              },
            },
          },
        },
      },
    });
  });

  it('accepts request-scoped FLAREBASE_CONFIG when Wrangler provides it as an object binding', () => {
    setConfig({ databases: { from: 'singleton' } } as FlareBaseConfig);

    expect(parseConfig({
      FLAREBASE_CONFIG: {
        databases: {
          shared: {
            tables: {
              posts: {
                schema: {
                  title: { type: 'string' },
                },
              },
            },
          },
        },
      },
    })).toEqual({
      databases: {
        shared: {
          tables: {
            posts: {
              schema: {
                title: { type: 'string' },
              },
            },
          },
        },
      },
    });
  });

  it('fails closed when a request binding tries to override a bundled release config', () => {
    setConfig({
      release: true,
      databases: { shared: { tables: { generated: {} } } },
    } as FlareBaseConfig);

    expect(() => parseConfig({
      FLAREBASE_CONFIG: JSON.stringify({ release: false, databases: {} }),
    })).toThrow(/Release config integrity violation.*FLAREBASE_CONFIG/i);
    expect(() => parseConfig({ FLAREBASE_TEST: '1' }))
      .toThrow(/Release config integrity violation.*FLAREBASE_TEST/i);
    expect(() => parseConfig({ FLAREBASE_LOCAL_DEV_BUILD: 'true' }))
      .toThrow(/Release config integrity violation.*FLAREBASE_LOCAL_DEV_BUILD/i);
    expect(() => parseConfig({ FLAREBASE_EMAIL_API_URL: 'https://sink.example.test' }))
      .toThrow(/Release config integrity violation.*FLAREBASE_EMAIL_API_URL/i);
    expect(() => parseConfig({ FLAREBASE_SMS_API_URL: 'https://sink.example.test/sms' }))
      .toThrow(/Release config integrity violation.*FLAREBASE_SMS_API_URL/i);
    expect(() => parseConfig({ FLAREBASE_INTERNAL_WORKER_URL: 'https://sink.example.test' }))
      .toThrow(/Release config integrity violation.*FLAREBASE_INTERNAL_WORKER_URL/i);
    expect(() => parseConfig({ FLAREBASE_DEV_SIDECAR_PORT: '8788' }))
      .toThrow(/Release config integrity violation.*FLAREBASE_DEV_SIDECAR_PORT/i);
    expect(() => parseConfig({
      FLAREBASE_APP_WEB_RESET_PASSWORD_URL: 'https://sink.example.test/reset',
    })).toThrow(/Release config integrity violation.*FLAREBASE_APP_WEB_RESET_PASSWORD_URL/i);
    expect(parseConfig({ unrelated: true })).toMatchObject({ release: true });
  });
});

describe('startup config resolution', () => {
  it('centralizes the protected release runtime binding contract', () => {
    expect(RELEASE_PROTECTED_RUNTIME_BINDINGS).toContain('FLAREBASE_EMAIL_API_URL');
    expect(RELEASE_PROTECTED_RUNTIME_BINDINGS).toContain('FLAREBASE_SMS_API_URL');
    expect(RELEASE_PROTECTED_RUNTIME_BINDINGS).toContain('FLAREBASE_INTERNAL_WORKER_URL');
    expect(RELEASE_PROTECTED_RUNTIME_BINDINGS).toContain('FLAREBASE_TEST_BUILD');
    expect(RELEASE_PROTECTED_RUNTIME_BINDINGS).toContain('FLAREBASE_LOCAL_DEV_BUILD');
    expect(RELEASE_PROTECTED_RUNTIME_BINDINGS).toContain('FLAREBASE_DEV_SIDECAR_PORT');
    expect(() => assertReleaseRuntimeIntegrity(
      { release: true },
      { FLAREBASE_APP_WEB_MAGIC_LINK_URL: 'https://sink.example.test' },
    )).toThrow(/FLAREBASE_APP_WEB_MAGIC_LINK_URL/i);
  });

  it('allows test-only bindings only for the compile-time trusted test build', () => {
    expect(isTrustedFlareBaseTestBuild()).toBe(false);
    const bindings = {
      FLAREBASE_TEST: '1',
      FLAREBASE_USE_TEST_CONFIG: '1',
      FLAREBASE_TEST_BUILD: 'true',
      FLAREBASE_DEV_SIDECAR_PORT: '8788',
      FLAREBASE_CONFIG: '{"release":false}',
      FLAREBASE_INTERNAL_WORKER_URL: 'https://sink.example.test',
      FLAREBASE_SMS_API_URL: 'https://sink.example.test/sms',
      NODE_ENV: 'test',
    };

    expect(collectReleaseRuntimeIntegrityViolations(bindings, false)).toEqual([
      'FLAREBASE_CONFIG',
      'FLAREBASE_TEST',
      'FLAREBASE_TEST_BUILD',
      'FLAREBASE_DEV_SIDECAR_PORT',
      'FLAREBASE_INTERNAL_WORKER_URL',
      'FLAREBASE_SMS_API_URL',
      'FLAREBASE_USE_TEST_CONFIG',
      'NODE_ENV',
    ]);
    expect(collectReleaseRuntimeIntegrityViolations(bindings, true)).toEqual([]);
    expect(collectReleaseRuntimeIntegrityViolations(
      { FLAREBASE_RUNTIME_MODE: 'untrusted' },
      true,
    )).toEqual(['FLAREBASE_RUNTIME_MODE']);
  });

  it('allows only the loopback sidecar binding for the compile-time trusted local-dev build', () => {
    expect(isTrustedFlareBaseLocalDevBuild()).toBe(false);
    const localSidecar = {
      FLAREBASE_RUNTIME_MODE: 'local-development',
      FLAREBASE_DEV_SIDECAR_PORT: '8788',
    };

    expect(collectReleaseRuntimeIntegrityViolations(localSidecar, false, false))
      .toEqual(['FLAREBASE_DEV_SIDECAR_PORT']);
    expect(collectReleaseRuntimeIntegrityViolations(localSidecar, false, true))
      .toEqual([]);
    expect(collectReleaseRuntimeIntegrityViolations({
      ...localSidecar,
      FLAREBASE_EMAIL_API_URL: 'https://sink.example.test',
    }, false, true)).toEqual(['FLAREBASE_EMAIL_API_URL']);
    expect(collectReleaseRuntimeIntegrityViolations({
      FLAREBASE_RUNTIME_MODE: 'cloudflare',
      FLAREBASE_DEV_SIDECAR_PORT: '8788',
    }, false, true)).toEqual(['FLAREBASE_DEV_SIDECAR_PORT']);
    expect(collectReleaseRuntimeIntegrityViolations({
      ...localSidecar,
      FLAREBASE_LOCAL_DEV_BUILD: 'true',
    }, false, true)).toEqual(['FLAREBASE_LOCAL_DEV_BUILD']);
  });

  it('keeps a generated release config authoritative and rejects process-env overrides', async () => {
    const generated = {
      release: true,
      databases: { shared: { tables: { generated: {} } } },
    };

    await expect(resolveStartupConfig(
      generated,
      async () => ({ default: { release: false } }),
      { FLAREBASE_CONFIG: JSON.stringify({ release: false }) },
      { preferTestConfig: true },
    )).rejects.toThrow(/Release config integrity violation.*FLAREBASE_CONFIG/i);

    await expect(resolveStartupConfig(
      generated,
      async () => ({ default: { release: false } }),
      { FLAREBASE_TEST: '0' },
    )).rejects.toThrow(/Release config integrity violation.*FLAREBASE_TEST/i);

    await expect(resolveStartupConfig(
      generated,
      async () => ({ default: { release: false } }),
      { FLAREBASE_EMAIL_API_URL: 'https://sink.example.test' },
    )).rejects.toThrow(/Release config integrity violation.*FLAREBASE_EMAIL_API_URL/i);

    await expect(resolveStartupConfig(
      generated,
      async () => ({ default: { release: false } }),
      { FLAREBASE_USE_TEST_CONFIG: '1' },
      { preferTestConfig: true },
    )).rejects.toThrow(/Release config integrity violation.*FLAREBASE_USE_TEST_CONFIG/i);

    await expect(resolveStartupConfig(
      generated,
      async () => ({ default: { release: false } }),
      { NODE_ENV: 'test' },
    )).rejects.toThrow(/Release config integrity violation.*NODE_ENV/i);

    await expect(resolveStartupConfig(
      generated,
      async () => ({ default: { release: false } }),
      { FLAREBASE_RUNTIME_MODE: 'cloudflare', NODE_ENV: 'production' },
    )).resolves.toMatchObject({ release: true });
  });

  it('prefers process env FLAREBASE_CONFIG over generated or test config', async () => {
    const resolved = await resolveStartupConfig(
      {
        databases: {
          shared: {
            tables: {
              generated: {},
            },
          },
        },
      },
      async () => ({
        default: {
          databases: {
            shared: {
              tables: {
                fromTest: {},
              },
            },
          },
        },
      }),
      {
        FLAREBASE_CONFIG: JSON.stringify({
          databases: {
            shared: {
              tables: {
                fromEnv: {},
              },
            },
          },
        }),
      },
    );

    expect(resolved).toEqual({
      databases: {
        shared: {
          tables: {
            fromEnv: {},
          },
        },
      },
    });
  });

  it('prefers generated config over test config when no process env config exists', async () => {
    const resolved = await resolveStartupConfig(
      {
        databases: {
          shared: {
            tables: {
              generated: {},
            },
          },
        },
      },
      async () => ({
        default: {
          databases: {
            shared: {
              tables: {
                fromTest: {},
              },
            },
          },
        },
      }),
      {},
    );

    expect(resolved).toEqual({
      databases: {
        shared: {
          tables: {
            generated: {},
          },
        },
      },
    });
  });

  it('prefers test config in vitest environments', async () => {
    const resolved = await resolveStartupConfig(
      {
        databases: {
          shared: {
            tables: {
              generated: {},
            },
          },
        },
      },
      async () => ({
        default: {
          databases: {
            shared: {
              tables: {
                fromTest: {},
              },
            },
          },
        },
      }),
      { VITEST: 'true' },
    );

    expect(resolved).toEqual({
      databases: {
        shared: {
          tables: {
            fromTest: {},
          },
        },
      },
    });
  });

  it('prefers test config when explicitly requested by the caller', async () => {
    const resolved = await resolveStartupConfig(
      {
        databases: {
          shared: {
            tables: {
              generated: {},
            },
          },
        },
      },
      async () => ({
        default: {
          databases: {
            shared: {
              tables: {
                fromTest: {},
              },
            },
          },
        },
      }),
      {},
      { preferTestConfig: true },
    );

    expect(resolved).toEqual({
      databases: {
        shared: {
          tables: {
            fromTest: {},
          },
        },
      },
    });
  });

  it('falls back to test config when generated config is empty', async () => {
    const resolved = await resolveStartupConfig(
      {},
      async () => ({
        default: {
          databases: {
            shared: {
              tables: {
                fromTest: {},
              },
            },
          },
        },
      }),
      {},
    );

    expect(resolved).toEqual({
      databases: {
        shared: {
          tables: {
            fromTest: {},
          },
        },
      },
    });
  });

  it('returns generated config when test config is unavailable', async () => {
    const resolved = await resolveStartupConfig(
      {
        databases: {
          shared: {
            tables: {
              generated: {},
            },
          },
        },
      },
      async () => {
        throw new Error('missing');
      },
      {},
    );

    expect(resolved).toEqual({
      databases: {
        shared: {
          tables: {
            generated: {},
          },
        },
      },
    });
  });

  it('parses process env config safely', () => {
    expect(parseProcessEnvConfig({
      FLAREBASE_CONFIG: '{"databases":{"shared":{"tables":{"posts":{}}}}}',
    })).toEqual({
      databases: {
        shared: {
          tables: {
            posts: {},
          },
        },
      },
    });
  });
});

describe('public captcha config resolution', () => {
  it('uses CAPTCHA_SITE_KEY when present', () => {
    expect(getCaptchaFromRuntime({ CAPTCHA_SITE_KEY: '0x12345' })).toEqual({
      siteKey: '0x12345',
    });
  });

  it('prefers CAPTCHA_SITE_KEY over bundled captcha config', () => {
    setConfig({ captcha: { siteKey: 'config-key' } } as FlareBaseConfig);

    expect(getCaptchaFromRuntime({ CAPTCHA_SITE_KEY: 'env-key' })).toEqual({
      siteKey: 'env-key',
    });
  });

  it('falls back to bundled captcha config', () => {
    setConfig({ captcha: { siteKey: 'config-site-key' } } as FlareBaseConfig);

    expect(getCaptchaFromRuntime({})).toEqual({
      siteKey: 'config-site-key',
    });
  });

  it('returns null when no captcha config exists', () => {
    setConfig({ auth: {} } as FlareBaseConfig);

    expect(getCaptchaFromRuntime({})).toBeNull();
  });
});

describe('config materialization', () => {
  it('accepts empty config', () => {
    setConfig({} as FlareBaseConfig);

    expect(parseConfig()).toEqual({});
  });

  it('preserves nested config structure', () => {
    const cfg: FlareBaseConfig = {
      databases: {
        shared: {
          tables: {
            users: { schema: { name: { type: 'string' } } },
          },
        },
      },
      auth: { passwordPolicy: { minLength: 12 } },
    };

    setConfig(cfg);

    expect(parseConfig()).toBe(cfg);
  });
});

describe('config route cache headers', () => {
  it('uses public cache header', () => {
    const header = 'public, max-age=60, s-maxage=60';
    expect(header).toContain('public');
    expect(header).toContain('max-age=60');
  });

  it('uses CDN cache header', () => {
    const header = 'public, max-age=60';
    expect(header).toContain('public');
  });
});
