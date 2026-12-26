import { describe, it, expect } from 'vitest';
import {
  defineActor,
  defineConfig,
  defineFunction,
  FlareBaseError,
  FunctionError,
  createErrorResponse,
  materializeConfig,
  matchesLiveCondition,
  resolveAdminI18n,
  resolveAdminMenu,
  resolveDatabaseTables,
  resolveLocalizedString,
  getRoomActionHandlers,
  getRoomHooks,
  getRoomStateConfig,
  resolveCaptchaHostnames,
  type FlareBaseConfig,
} from '../src/index.js';

describe('defineConfig', () => {
  it.each([
    [{ databases: { shared: {} } }, 'config.databases'],
    [{ d1: { extra: { binding: 'EXTRA' } } }, 'config.d1'],
  ])('rejects a retired database layout in both typed and raw config', (value, field) => {
    const config = value as unknown as FlareBaseConfig;
    expect(() => defineConfig(config)).toThrow(`${field} has been removed`);
    expect(() => materializeConfig(config)).toThrow(`${field} has been removed`);
  });

  it('validates mixed storage and rejects cross-store physical references', () => {
    const selfReference = { type: 'string', references: 'topics(id)' } as const;
    const valid = defineConfig({ database: { tables: {
      posts: { storage: 'd1' },
      topics: { storage: 'do', schema: { parentId: selfReference } },
    } } });
    expect(resolveDatabaseTables(valid).topics.storage).toBe('do');
    expect(() => materializeConfig({ database: { tables: { bad: { storage: 'other' } } } } as unknown as FlareBaseConfig))
      .toThrow(/storage must be/);
    expect(() => defineConfig({ database: { tables: {
      posts: { schema: { topicId: selfReference } },
      topics: { storage: 'do' },
    } } })).toThrow(/across storage boundaries/);
    expect(() => defineConfig({ database: { tables: {
      topics: { storage: 'do' },
      notes: { storage: 'do', schema: { topicId: selfReference } },
    } } })).toThrow(/across storage boundaries/);
  });

  it('rejects a PostgreSQL migration on the primary database', () => {
    const config = { database: { tables: { posts: { migrations: [{
      version: 2, description: 'Test migration', up: 'SELECT 1', upPg: 'SELECT 2',
    }] } } } };
    expect(() => defineConfig(config)).toThrow(/database.tables.posts.migrations\[0\].upPg/);
  });
  it.each([{ provider: 'd1' }, { provider: 'postgres' }, { connectionString: 'AUTH_OLD_URL' }])(
    'rejects removed authentication storage selectors at runtime (%o)',
    (auth) => {
      const config = { auth } as unknown as Parameters<typeof defineConfig>[0];
      expect(() => materializeConfig(config)).toThrow(/Authentication uses the primary DB binding/);
      expect(() => defineConfig(config)).toThrow(/Authentication uses the primary DB binding/);
    },
  );
  it('resolves plugin tables in the flat catalog without adding a namespace or mutating app tables', () => {
    const config = defineConfig({
      database: { tables: { reports: {} } },
      plugins: [{ name: 'example', pluginApiVersion: 1, config: {}, tables: { events: {} } }],
    });
    expect(resolveDatabaseTables(config)).toEqual({ reports: {}, events: {} });
    expect(config.database?.tables).toEqual({ reports: {} });
    expect(config).not.toHaveProperty('databases');
  });

  it('rejects internal names, case aliases, collisions with FTS objects, and mixed layouts', () => {
    expect(() => defineConfig({ database: { tables: { _users: {} } } })).toThrow(/reserved/);
    expect(() => defineConfig({ database: { tables: { Posts: {}, posts: {} } } })).toThrow(/duplicate/);
    expect(() => defineConfig({
      database: { tables: { posts: { fts: ['title'] }, posts_fts_data: {} } },
    })).toThrow(/FTS/);
    expect(() => defineConfig({
      database: { tables: { posts: { schema: { id: { type: 'number' } } } } },
    })).toThrow(/cannot be type-overridden/);
    expect(() => defineConfig({ database: {}, databases: {} } as FlareBaseConfig)).toThrow(/config.databases has been removed/);
  });

  it('should return the config object — primary table catalog', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: {
            schema: {
              title: { type: 'string', required: true },
            },
            access: {
              read: () => true,
              insert: (auth) => auth !== null,
            },
          },
        },
      },
    });

    expect(config.database?.tables?.posts).toBeDefined();
    expect(config.database?.tables?.posts).toHaveProperty('schema');
    expect(config.database?.tables?.posts).toHaveProperty('access');
  });

  it('should accept a complete config with all sections', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: {
            schema: {
              title: { type: 'string', required: true },
              content: { type: 'text' },
              authorId: { type: 'string' },
            },
            access: {
              read: (_auth, _row) => true,
              insert: (auth) => auth !== null,
              update: (auth, row) => auth?.id === row['authorId'],
              delete: (auth, row) => auth?.id === row['authorId'],
            },
            indexes: [{ fields: ['authorId'] }],
            fts: ['title', 'content'],
          },
          docs: {
            schema: { title: { type: 'string', required: true } },
          },
        },
      },
      auth: {
        emailAuth: true,
        anonymousAuth: false,
        allowedOAuthProviders: ['google'],
        oauth: {
          google: {
            clientId: 'google-client-id',
            clientSecret: 'google-client-secret',
          },
        },
        session: { accessTokenTTL: '15m', refreshTokenTTL: '28d' },
      },
      storage: {
        buckets: {
          avatars: {
            access: {
              read: (_auth, _file) => true,
              write: (auth, _file) => auth !== null,
            },
          },
        },
      },
      cors: { origin: '*' },
      rateLimiting: {
        global: { requests: 1000, window: '1m' },
        auth: { requests: 10, window: '1m' },
      },
      databaseLive: { authTimeoutMs: 5000 },
      functions: { scheduleFunctionTimeout: '30s' },
      cloudflare: { extraCrons: ['15 * * * *'] },
    });

    expect(config.auth?.emailAuth).toBe(true);
    expect(config.auth?.allowedOAuthProviders).toEqual(['google']);
    expect((config.auth?.oauth?.google as { clientId: string } | undefined)?.clientId).toBe('google-client-id');
    expect(config.storage?.buckets?.avatars).toBeDefined();
    expect(config.cors?.origin).toBe('*');
    expect(config.rateLimiting?.global?.requests).toBe(1000);
    expect(config.databaseLive?.authTimeoutMs).toBe(5000);
    expect(config.functions?.scheduleFunctionTimeout).toBe('30s');
    expect(config.cloudflare?.extraCrons).toEqual(['15 * * * *']);
  });

  it.each([false, true])('rejects instance discovery on a retired database block (instance=%s)', (instance) => {
    const config = { databases: { workspace: { instance, admin: { instances: {
      source: 'manual', targetLabel: 'Workspace',
    } } } } };
    expect(() => defineConfig(config as FlareBaseConfig)).toThrow(/config.databases has been removed/);
  });

  it('should reject non-string cloudflare.extraCrons entries', () => {
    expect(() =>
      defineConfig({
        cloudflare: {
          extraCrons: ['0 * * * *', '' as string],
        },
      }),
    ).toThrow(/cloudflare\.extraCrons\[1\]/);
  });

  it('should reject unsupported Cloudflare cron syntax', () => {
    expect(() =>
      defineConfig({
        cloudflare: {
          extraCrons: ['0 3 L * *'],
        },
      }),
    ).toThrow(/portable FlareBase cron/);
  });

  it('should validate plugin schedule crons with the shared portable grammar', () => {
    expect(() => defineConfig({
      plugins: [{
        name: 'synthetic-plugin',
        pluginApiVersion: 1,
        config: {},
        functions: {
          invalidSchedule: defineFunction({
            trigger: { type: 'schedule', cron: '0 3 * * MON' },
            handler: async () => undefined,
          }),
        },
      }],
    })).toThrow(/synthetic-plugin.*invalidSchedule.*invalid cron/);
  });

  it('should accept empty config', () => {
    const config = defineConfig({});
    expect(config).toEqual({});
  });



  it('should accept frontend config for a built static bundle', () => {
    const config = defineConfig({
      frontend: {
        directory: './web/dist',
        mountPath: '/app',
        spaFallback: true,
        headers: { 'X-Frame-Options': 'DENY' },
      },
    });

    expect(config.frontend).toEqual({
      directory: './web/dist',
      mountPath: '/app',
      spaFallback: true,
      headers: { 'X-Frame-Options': 'DENY' },
    });
  });



  it('should reject empty frontend.directory values', () => {
    expect(() => defineConfig({
      frontend: {
        directory: '   ',
      },
    })).toThrow(/frontend\.directory must be a non-empty string/);
  });

  it('should reject frontend.mountPath values without a leading slash', () => {
    expect(() => defineConfig({
      frontend: {
        directory: './web/dist',
        mountPath: 'app',
      },
    })).toThrow(/frontend\.mountPath must start with "\/"/);
  });

  it('should reject non-boolean frontend.spaFallback values', () => {
    expect(() => defineConfig({
      frontend: {
        directory: './web/dist',
        spaFallback: 'yes' as never,
      },
    })).toThrow(/frontend\.spaFallback must be a boolean/);
  });

  it('should reject invalid or response-framing frontend headers', () => {
    expect(() => defineConfig({
      frontend: {
        directory: './web/dist',
        headers: { 'Content-Length': '10' },
      },
    })).toThrow(/frontend\.headers cannot override Content-Length/);

    expect(() => defineConfig({
      frontend: {
        directory: './web/dist',
        headers: { 'X-Test': 42 as never },
      },
    })).toThrow(/frontend\.headers must contain non-empty names and string values/);
  });

  it('should reject removed rules aliases', () => {
    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: {
              access: {
                read: () => true,
              },
              rules: {
                read: () => true,
              },
            } as any,
          },
        },
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at database\.tables\.posts\.rules\. Use database\.tables\.posts\.access instead\./,
    );

    expect(() =>
      defineConfig({
        storage: {
          buckets: {
            avatars: {
              rules: {
                read: () => true,
              },
            } as any,
          },
        },
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at storage\.buckets\.avatars\.rules\. Use storage\.buckets\.avatars\.access instead\./,
    );
  });

  it('should reject removed room handler aliases', () => {
    expect(() =>
      defineConfig({
        room: {
          onCreate: () => {},
        } as any,
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at room\.onCreate\. Move it to room\.handlers\.lifecycle\.onCreate\./,
    );
  });

  it('should accept canonical room state/hooks config', () => {
    const action = () => 'ok';
    const onJoin = () => {};
    const beforeSend = () => {};

    const config = defineConfig({
      room: {
        access: {
          join: (auth) => auth !== null,
          signal: (auth, _roomId, event) => auth !== null && event.length > 0,
          admin: (auth) => auth?.role === 'admin',
        },
        state: {
          actions: {
            RENAME: action,
          },
        },
        hooks: {
          lifecycle: {
            onJoin,
          },
          signals: {
            beforeSend,
          },
        },
      },
    });

    expect(getRoomStateConfig(config.room)?.actions?.RENAME).toBe(action);
    expect(getRoomActionHandlers(config.room)?.RENAME).toBe(action);
    expect(getRoomHooks(config.room)?.lifecycle?.onJoin).toBe(onJoin);
    expect(config.room?.hooks?.signals?.beforeSend).toBe(beforeSend);
  });

  it('should normalize legacy room handlers into canonical room state/hooks', () => {
    const action = () => 'ok';
    const onCreate = () => {};

    const config = defineConfig({
      room: {
        handlers: {
          actions: {
            START: action,
          },
          lifecycle: {
            onCreate,
          },
        },
      },
    });

    expect(config.room?.state?.actions?.START).toBe(action);
    expect(config.room?.hooks?.lifecycle?.onCreate).toBe(onCreate);
    expect(getRoomActionHandlers(config.room)?.START).toBe(action);
    expect(getRoomHooks(config.room)?.lifecycle?.onCreate).toBe(onCreate);
  });

  it('should allow room handler normalization to be materialized more than once', () => {
    const action = () => 'ok';
    const config = defineConfig({
      room: {
        handlers: {
          actions: {
            START: action,
          },
        },
      },
    });

    expect(() => materializeConfig(config)).not.toThrow();
    expect(config.room?.state?.actions?.START).toBe(action);
    expect(config.room?.handlers?.actions?.START).toBe(action);
  });

  it('should reject conflicting canonical and legacy room config for the same behavior', () => {
    expect(() =>
      defineConfig({
        room: {
          state: {
            actions: {
              START: () => 'state',
            },
          },
          handlers: {
            actions: {
              START: () => 'legacy',
            },
          },
        },
      }),
    ).toThrow(
      /room cannot define both handlers\.actions and state\.actions\. Use the canonical state\.actions shape only once\./,
    );
  });

  it('should reject removed functions.hookTimeout alias', () => {
    expect(() =>
      defineConfig({
        functions: {
          hookTimeout: '5s',
        } as any,
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at functions\.hookTimeout\. Blocking auth\/storage hook timeouts are fixed internally\./,
    );
  });

  it('should reject removed schema aliases and missing migration descriptions', () => {
    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: {
              schema: {
                authorId: { type: 'string', ref: 'users' },
              },
            },
          },
        },
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at database\.tables\.posts\.schema\.authorId\.ref\. Use references instead\./,
    );

    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: {
              schema: {
                authorId: { type: 'string', references: 'users' },
              },
              migrations: [{ version: 2, description: '', up: 'ALTER TABLE posts ADD COLUMN authorId TEXT;' }],
            },
          },
        },
      }),
    ).toThrow(
      /database\.tables\.posts\.migrations\[0\]\.description is required\. Add a short summary such as "Add slug column"\./,
    );
  });

  it('should reject removed auth and storage legacy fields', () => {
    expect(() =>
      defineConfig({
        auth: {
          shardCount: 2,
        } as any,
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at auth\.shardCount\. Auth shards are fixed internally now, so remove shardCount from the config\./,
    );

    expect(() =>
      defineConfig({
        storage: {
          buckets: {
            avatars: {
              maxFileSize: '5MB',
              access: {
                write: () => true,
              },
            } as any,
          },
        },
      }),
    ).toThrow(
      /Legacy config syntax is no longer supported at storage\.buckets\.avatars\.maxFileSize\. Validate file\.size inside storage\.buckets\.avatars\.access\.write instead\./,
    );
  });

  it('should accept table without schema (schemaless CRUD)', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: {},
        },
      },
    });
    expect(config.database?.tables?.posts).toBeDefined();
  });

  it('preserves independent table Rules inside the primary catalog', async () => {
    const config = defineConfig({ database: { tables: {
      posts: { access: { read: true } },
      profiles: { access: { read: (auth, row) => auth?.id === row.owner } },
    } } });
    const tables = resolveDatabaseTables(config);
    expect(tables.posts?.access?.read).toBe(true);
    const read = tables.profiles?.access?.read;
    if (typeof read !== 'function') throw new Error('Missing profile rule.');
    expect(await read({ id: 'me' }, { owner: 'me' })).toBe(true);
    expect(await read({ id: 'other' }, { owner: 'me' })).toBe(false);
  });

  it('should throw on invalid field type value', () => {
    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: { schema: { title: { type: 'blah' as any } } },
          },
        },
      }),
    ).toThrow("invalid type 'blah'");
  });

  // ─── Auto-field type override blocking ───

  it('should throw when auto-field id is type-overridden', () => {
    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: { schema: { id: { type: 'number', primaryKey: true } as any } },
          },
        },
      }),
    ).toThrow("auto-field 'id' cannot be type-overridden");
  });

  it('should throw when auto-field createdAt is type-overridden', () => {
    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: { schema: { createdAt: { type: 'string' } as any } },
          },
        },
      }),
    ).toThrow("auto-field 'createdAt' cannot be type-overridden");
  });

  it('should throw when auto-field updatedAt is type-overridden', () => {
    expect(() =>
      defineConfig({
        database: {
          tables: {
            posts: { schema: { updatedAt: { type: 'number' } as any } },
          },
        },
      }),
    ).toThrow("auto-field 'updatedAt' cannot be type-overridden");
  });

  it('should allow auto-field set to false (disable)', () => {
    const config = defineConfig({
      database: {
        tables: {
          logs: { schema: { updatedAt: false, message: { type: 'text' } } },
        },
      },
    });
    expect(config.database?.tables?.logs).toBeDefined();
  });

  it('should allow all auto-fields disabled with false', () => {
    const config = defineConfig({
      database: {
        tables: {
          raw: {
            schema: { id: false, createdAt: false, updatedAt: false, data: { type: 'json' } },
          },
        },
      },
    });
    expect(config.database?.tables?.raw).toBeDefined();
  });

  it('should allow schema without mentioning auto-fields at all', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: { schema: { title: { type: 'string' } } },
        },
      },
    });
    expect(config.database?.tables?.posts?.schema?.title).toEqual({ type: 'string' });
  });

  it.each(['_fts', '_fts_text'])('rejects reserved internal search field %s', (field) => {
    expect(() => defineConfig({
      database: {
        tables: {
          blocks: {
            schema: {
              [field]: { type: field === '_fts' ? 'json' : 'string' },
            },
          },
        },
      },
    })).toThrow(`field name '${field}' is reserved for internal search state`);
  });

  it.each(['_fts', '_fts_text'])('rejects reserved internal FTS source %s', (field) => {
    expect(() => defineConfig({
      database: {
        tables: {
          blocks: {
            schema: { title: { type: 'string' } },
            fts: [field],
          },
        },
      },
    })).toThrow(`FTS field '${field}' is reserved for internal search state`);
  });

  it.each(['docs_fts', 'docs_ai', 'docs_ad', 'docs_au'])(
    'rejects SQLite table name collision with managed FTS artifact %s',
    (artifactName) => {
      expect(() => defineConfig({
        database: {
          tables: {
            docs: {
              schema: { title: { type: 'string' } },
              fts: ['title'],
            },
            [artifactName]: { schema: { value: { type: 'string' } } },
          },
        },
      })).toThrow(/collides with the FTS objects/);
    },
  );

  it('does not reserve index names from the retired PostgreSQL provider', () => {
    const config = defineConfig({ database: { tables: {
      docs: { schema: { title: { type: 'string' } }, fts: ['title'] },
      idx_docs_fts_text_trgm: {},
    } } });
    expect(Object.keys(resolveDatabaseTables(config))).toEqual(['docs', 'idx_docs_fts_text_trgm']);
  });

  it('should preserve access and handlers across runtime config surfaces', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: {
            access: {
              read: () => true,
            },
            handlers: {
              hooks: {
                onEnrich: (_auth, record) => record,
              },
            },
          },
        },
      },
      storage: {
        buckets: {
          uploads: {
            access: {
              write: (auth) => auth !== null,
            },
            handlers: {
              hooks: {
                beforeUpload: () => ({ owner: 'user-1' }),
              },
            },
          },
        },
      },
      push: {
        access: {
          send: (auth) => auth !== null,
        },
        handlers: {
          hooks: {
            beforeSend: (_auth, input) => input,
          },
        },
      },
      auth: {
        access: {
          linkPhone: (input, ctx) => !!ctx.auth && !!input?.phone,
          changePassword: (_input, ctx) => !!ctx.auth,
          passkeysAuthenticate: (input) => typeof input?.credentialId === 'string',
          oauthRedirect: (input) => typeof input?.provider === 'string',
          oauthLinkCallback: (input) => typeof input?.linkUserId === 'string',
        },
        handlers: {
          hooks: {
            enrich: async () => ({ projectRole: 'admin' }),
          },
          email: {
            onSend: () => undefined,
          },
          sms: {
            onSend: () => undefined,
          },
        },
      },
      room: {
        handlers: {
          lifecycle: {
            onJoin: () => {},
          },
          actions: {
            MOVE: () => ({ ok: true }),
          },
          timers: {
            tick: () => {},
          },
        },
      },
    });

    expect(config.database?.tables?.posts?.access?.read).toBeTypeOf('function');
    expect(config.database?.tables?.posts?.handlers?.hooks?.onEnrich).toBeTypeOf(
      'function',
    );
    expect(config.storage?.buckets?.uploads?.access?.write).toBeTypeOf('function');
    expect(config.storage?.buckets?.uploads?.handlers?.hooks?.beforeUpload).toBeTypeOf('function');
    expect(config.push?.access?.send).toBeTypeOf('function');
    expect(config.push?.handlers?.hooks?.beforeSend).toBeTypeOf('function');
    expect(config.auth?.access?.linkPhone).toBeTypeOf('function');
    expect(config.auth?.access?.changePassword).toBeTypeOf('function');
    expect(config.auth?.access?.passkeysAuthenticate).toBeTypeOf('function');
    expect(config.auth?.access?.oauthRedirect).toBeTypeOf('function');
    expect(config.auth?.access?.oauthLinkCallback).toBeTypeOf('function');
    expect(config.auth?.handlers?.hooks?.enrich).toBeTypeOf('function');
    expect(config.auth?.handlers?.email?.onSend).toBeTypeOf('function');
    expect(config.auth?.handlers?.sms?.onSend).toBeTypeOf('function');
    expect(config.room?.handlers?.lifecycle?.onJoin).toBeTypeOf('function');
    expect(config.room?.handlers?.actions?.MOVE).toBeTypeOf('function');
    expect(config.room?.handlers?.timers?.tick).toBeTypeOf('function');
  });

  it('resolves plugin-only tables and preserves their access rules and hooks', () => {
    const config = defineConfig({
      plugins: [
        {
          name: 'plugin-a',
          pluginApiVersion: 1,
          manifest: {
            description: 'Example plugin',
            configTemplate: {
              apiKey: 'CHANGE_ME',
            },
          },
          config: {},
          tables: {
            events: {
              access: {
                read: () => true,
              },
              handlers: {
                hooks: {
                  onEnrich: (_auth, record) => record,
                },
              },
            },
          },
        },
      ],
    });

    expect(config).not.toHaveProperty('databases');
    expect(config.database).toBeUndefined();
    const tables = resolveDatabaseTables(config);
    expect(Object.keys(tables)).toEqual(['events']);
    expect(tables.events?.access?.read).toBeTypeOf(
      'function',
    );
    expect(
      tables.events?.handlers?.hooks?.onEnrich,
    ).toBeTypeOf('function');
    expect(config.plugins?.[0]?.manifest?.description).toBe('Example plugin');
    expect(config.plugins?.[0]?.manifest?.configTemplate).toEqual({ apiKey: 'CHANGE_ME' });
  });

  it('rejects collisions between plugin and app tables, plugin tables, and plugin functions', () => {
    const tablePlugin = { name: 'audit-plugin', pluginApiVersion: 1, config: {}, tables: { events: {} } };
    expect(() => defineConfig({ database: { tables: { Events: {} } }, plugins: [tablePlugin] })).toThrow(/duplicate business table 'events'/);
    expect(() => defineConfig({ plugins: [tablePlugin, { ...tablePlugin, name: 'second-plugin' }] })).toThrow(/duplicate business table 'events'/);
    const report = defineFunction({ trigger: { type: 'http', method: 'GET' }, handler: async () => 'example' });
    const otherReport = defineFunction({ trigger: { type: 'http', method: 'POST' }, handler: async () => 'other' });
    const functionPlugin = { name: 'audit-plugin', pluginApiVersion: 1, config: {}, functions: { report } };
    expect(() => defineConfig({ plugins: [
      functionPlugin, { ...functionPlugin, name: 'second-plugin', functions: { report: otherReport } },
    ] })).toThrow(/Duplicate function name 'report'.*second-plugin.*audit-plugin/);
  });

  it('rejects reserved plugin table and function names', () => {
    const base = { name: 'audit-plugin', pluginApiVersion: 1, config: {} };
    const report = defineFunction({ trigger: { type: 'http' }, handler: async () => 'example' });
    expect(() => defineConfig({ plugins: [{ ...base, tables: { _users: {} } }] })).toThrow(/reserved table/);
    for (const name of ['__hook__/probe', 'report#run', '/report', 'reports/../secret']) {
      expect(() => defineConfig({ plugins: [{ ...base, functions: { [name]: report } }] })).toThrow(/reserved function name/);
    }
  });

  it('should reject plugins built against a different plugin API version', () => {
    expect(() =>
      defineConfig({
        plugins: [
          {
            name: 'plugin-a',
            pluginApiVersion: 999,
            config: {},
          },
        ],
      }),
    ).toThrow(/targets pluginApiVersion '999'/);
  });

  it('should reject service key kids that contain underscores', () => {
    expect(() =>
      defineConfig({
        serviceKeys: {
          keys: [
            {
              kid: 'backend_api',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_BACKEND',
            },
          ],
        },
      }),
    ).toThrow(/Underscore is reserved/);
  });

  it('should reject duplicate service key kids', () => {
    expect(() =>
      defineConfig({
        serviceKeys: {
          keys: [
            {
              kid: 'backend',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_BACKEND',
            },
            {
              kid: 'backend',
              tier: 'scoped',
              scopes: ['db:table:posts:read'],
              secretSource: 'dashboard',
              secretRef: 'SERVICE_KEY_ANALYTICS',
            },
          ],
        },
      }),
    ).toThrow(/Duplicate Service Key kid 'backend'/);
  });

  it.each(['d1:database:analytics:exec', 'd1:*'])('rejects removed Service Key scope %s', (scope) => {
    expect(() => defineConfig({
      serviceKeys: {
        keys: [{ kid: 'backend', tier: 'scoped', scopes: [scope], secretSource: 'dashboard', secretRef: 'BACKEND_KEY' }],
      },
    })).toThrow(/standalone D1 scopes were removed/);
  });

  it.each(['sql:namespace:shared:exec', 'sql:*'])('rejects removed Service Key scope %s', (scope) => {
    expect(() => defineConfig({
      serviceKeys: {
        keys: [{ kid: 'backend', tier: 'scoped', scopes: [scope], secretSource: 'dashboard', secretRef: 'BACKEND_KEY' }],
      },
    })).toThrow(/application SQL scopes were removed/);
  });

  it('should reject dashboard service keys without secretRef', () => {
    expect(() =>
      defineConfig({
        serviceKeys: {
          keys: [
            {
              kid: 'backend',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'dashboard',
            },
          ],
        },
      }),
    ).toThrow(/requires a non-empty secretRef/);
  });

  it('should reject inline service keys without inlineSecret', () => {
    expect(() =>
      defineConfig({
        serviceKeys: {
          keys: [
            {
              kid: 'backend',
              tier: 'root',
              scopes: ['*'],
              secretSource: 'inline',
            },
          ],
        },
      }),
    ).toThrow(/requires a non-empty inlineSecret/);
  });
});

describe('defineFunction', () => {
  it('should accept DB trigger function (table field — #133 §21)', () => {
    const fn = defineFunction({
      trigger: { type: 'db', table: 'posts', event: 'create' },
      handler: async () => {},
    });

    expect(fn.trigger.type).toBe('db');
    expect((fn.trigger as any).table).toBe('posts');
  });

  it('should accept HTTP trigger function', () => {
    const fn = defineFunction({
      trigger: { type: 'http', method: 'POST', path: '/api/webhook/stripe' },
      customBearerAuth: true,
      maxRequestBodyBytes: 4 * 1024 * 1024,
      handler: async () => {},
    });

    expect(fn.trigger.type).toBe('http');
    expect(fn.customBearerAuth).toBe(true);
    expect(fn.maxRequestBodyBytes).toBe(4 * 1024 * 1024);
  });

  it('should accept schedule trigger function', () => {
    const fn = defineFunction({
      trigger: { type: 'schedule', cron: '0 9 * * *' },
      handler: async () => {},
    });

    expect(fn.trigger.type).toBe('schedule');
  });

  it('should accept auth trigger function', () => {
    const fn = defineFunction({
      trigger: { type: 'auth', event: 'afterSignUp' },
      handler: async () => {},
    });

    expect(fn.trigger.type).toBe('auth');
  });
});

describe('FlareBaseError', () => {
  it('should create error with code and message', () => {
    const err = new FlareBaseError(400, 'Validation failed.');
    expect(err.code).toBe(400);
    expect(err.message).toBe('Validation failed.');
    expect(err.data).toBeUndefined();
  });

  it('should create error with field-level data', () => {
    const err = new FlareBaseError(400, 'Validation failed.', {
      title: { code: 'required', message: 'Field is required.' },
      email: { code: 'invalid_format', message: 'Invalid email format.' },
    });

    expect(err.data?.title.code).toBe('required');
    expect(err.data?.email.code).toBe('invalid_format');
  });

  it('should serialize to JSON matching format', () => {
    const err = new FlareBaseError(400, 'Validation failed.', {
      title: { code: 'required', message: 'Field is required.' },
    });

    const json = err.toJSON();
    expect(json).toEqual({
      code: 400,
      message: 'Validation failed.',
      data: {
        title: { code: 'required', message: 'Field is required.' },
      },
    });
  });

  it('should omit data field when not provided', () => {
    const err = new FlareBaseError(404, 'Not found.');
    const json = err.toJSON();

    expect(json).toEqual({ code: 404, message: 'Not found.' });
    expect(json).not.toHaveProperty('data');
  });
});

describe('Config serialization pipeline', () => {
  it('defineConfig → JSON.stringify → JSON.parse preserves non-function fields', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: {
            schema: {
              title: { type: 'string', required: true, min: 3, max: 200 },
              content: { type: 'text' },
              views: { type: 'number', default: 0 },
            },
            // Function-based rules are dropped by JSON.stringify (esbuild bundle is source-of-truth)
            fts: ['title', 'content'],
            indexes: [{ fields: ['views'] }],
          },
        },
      },
      auth: { emailAuth: true, session: { accessTokenTTL: '15m' } },
    });

    // Simulates the statically bundled runtime config
    const serialized = JSON.stringify(config);
    const parsed = JSON.parse(serialized);

    expect(parsed.database.tables.posts.schema.title.type).toBe('string');
    expect(parsed.database.tables.posts.fts).toEqual(['title', 'content']);
    expect(parsed.auth.emailAuth).toBe(true);
  });

  it('config with function references → JSON.stringify drops functions silently', () => {
    const config = defineConfig({
      database: {
        tables: {
          posts: {
            schema: { title: { type: 'string', required: true } },
          },
        },
      },
    });

    // Simulate accidental function reference
    const configWithFn = { ...config, customHook: () => {} };
    const serialized = JSON.stringify(configWithFn);
    const parsed = JSON.parse(serialized);

    // Functions are silently dropped by JSON.stringify
    expect(parsed.customHook).toBeUndefined();
    // But the rest of the config survives
    expect(parsed.database.tables.posts.schema.title.type).toBe('string');
  });
});

describe('auth session cookie config', () => {
  it('accepts a safe opt-in refresh cookie configuration', () => {
    const config = defineConfig({
      auth: {
        session: {
          cookie: {
            enabled: true,
            name: 'flarebase-test-refresh',
            legacyNames: ['former-app-refresh'],
            sameSite: 'strict',
          },
        },
      },
    });

    expect(config.auth?.session?.cookie).toEqual({
      enabled: true,
      name: 'flarebase-test-refresh',
      legacyNames: ['former-app-refresh'],
      sameSite: 'strict',
    });
  });

  it('rejects unsafe cookie names and invalid SameSite values', () => {
    expect(() => defineConfig({
      auth: { session: { cookie: { enabled: true, name: 'bad; Path=/' } } },
    })).toThrow(/cookie-safe base name/);

    expect(() => defineConfig({
      auth: {
        session: {
          cookie: { enabled: true, sameSite: 'invalid' as 'strict' },
        },
      },
    })).toThrow(/sameSite/);

    expect(() => defineConfig({
      auth: {
        session: {
          cookie: { enabled: true, name: 'flarebase-admin-refresh' },
        },
      },
    })).toThrow(/reserved admin cookie name/);

    expect(() => defineConfig({
      auth: {
        session: {
          cookie: { enabled: true, name: 'current-refresh', legacyNames: ['current-refresh'] },
        },
      },
    })).toThrow(/must not contain the current cookie name/);

    expect(() => defineConfig({
      auth: {
        session: {
          cookie: { enabled: true, legacyNames: ['duplicate', 'duplicate'] },
        },
      },
    })).toThrow(/must not contain duplicates/);

    expect(() => defineConfig({
      auth: {
        session: {
          cookie: { enabled: true, legacyNames: ['unsafe; Path=/'] },
        },
      },
    })).toThrow(/legacyNames.*cookie-safe/);

    expect(() => defineConfig({
      auth: {
        session: {
          cookie: {
            enabled: true,
            legacyNames: Array.from({ length: 17 }, (_, index) => `former-${index}`),
          },
        },
      },
    })).toThrow(/at most 16/);
  });
});

describe('captcha config', () => {
  it('derives a sorted exact hostname set from every public origin surface', () => {
    const config = defineConfig({
      baseUrl: 'https://api.example.test',
      cors: { origin: ['https://app.example.test', 'https://api.example.test'] },
      auth: {
        allowedRedirectUrls: ['https://login.example.test/callback'],
        passkeys: { rpId: 'app.example.test', origin: 'https://passkey.example.test' },
      },
      captcha: {
        siteKey: 'synthetic-site-key',
        secretKey: 'synthetic-secret-key',
        hostnames: ['native.example.test'],
      },
    });

    expect(resolveCaptchaHostnames(config)).toEqual([
      'api.example.test',
      'app.example.test',
      'login.example.test',
      'native.example.test',
      'passkey.example.test',
    ]);
  });

  it.each([
    ['wildcard', ['*.example.test']],
    ['scheme', ['https://api.example.test']],
    ['port', ['api.example.test:8443']],
    ['path', ['api.example.test/path']],
    ['empty', []],
  ])('rejects an invalid %s hostname allowlist', (_label, hostnames) => {
    expect(() => defineConfig({
      captcha: {
        siteKey: 'synthetic-site-key',
        secretKey: 'synthetic-secret-key',
        hostnames,
      },
    })).toThrow(/1-10 exact hostnames/i);
  });

  it('rejects malformed keys, fail modes, and unbounded Siteverify timeouts', () => {
    expect(() => defineConfig({
      captcha: { siteKey: '', secretKey: 'secret' },
    })).toThrow(/siteKey/);
    expect(() => defineConfig({
      captcha: { siteKey: 'site', secretKey: '' },
    })).toThrow(/secretKey/);
    expect(() => defineConfig({
      captcha: { siteKey: 'site', secretKey: 'secret', failMode: 'maybe' as 'closed' },
    })).toThrow(/failMode/);
    expect(() => defineConfig({
      captcha: { siteKey: 'site', secretKey: 'secret', siteverifyTimeout: 30_001 },
    })).toThrow(/between 250 and 30000/);
  });

  it('requires hostname binding and runtime-only secrets for release CAPTCHA', () => {
    expect(() => defineConfig({ release: true, captcha: true })).toThrow(/exact hostname/i);
    expect(() => defineConfig({
      release: true,
      baseUrl: 'https://api.example.test',
      captcha: {
        siteKey: 'site',
        secretKey: 'must-not-be-bundled',
      },
    })).toThrow(/TURNSTILE_SECRET/);
    expect(() => defineConfig({
      release: true,
      baseUrl: 'https://api.example.test',
      captcha: { siteKey: 'site', failMode: 'open' },
    })).toThrow(/cannot use failMode: open/);

    expect(defineConfig({
      release: true,
      baseUrl: 'https://api.example.test',
      captcha: { siteKey: 'site' },
    }).captcha).toEqual({ siteKey: 'site' });
  });

  it('validates analytics.logs modes', () => {
    for (const logs of ['auto', 'do', 'console', 'off'] as const) {
      expect(defineConfig({ analytics: { logs } }).analytics).toEqual({ logs });
      expect(materializeConfig({ analytics: { logs } }).analytics).toEqual({ logs });
    }
    expect(() => defineConfig({ analytics: null as unknown as FlareBaseConfig['analytics'] }))
      .toThrow(/analytics must be an object/);
    expect(() => defineConfig({ analytics: { logs: 'invalid' as never } }))
      .toThrow(/analytics\.logs must be one of/);
    expect(() => materializeConfig({ analytics: { logs: 'file' as never } }))
      .toThrow(/analytics\.logs must be one of/);
  });

  it('validates inline config.actors and preserves typed defineActor definitions', () => {
    const config = defineConfig({
      actors: {
        proxy: defineActor<{ conn?: string }>({
          concurrency: 'serial',
          async onCall(ctx, method) {
            ctx.memory.conn = method;
            return ctx.key;
          },
          async onAlarm(ctx) {
            await ctx.alarm.delete();
          },
        }),
        inline: {
          concurrency: 'concurrent',
          onCall(ctx) {
            return ctx.memory;
          },
        },
      },
    });
    expect(typeof config.actors?.proxy.onCall).toBe('function');
    expect(typeof config.actors?.proxy.onAlarm).toBe('function');
    expect(config.actors?.inline.concurrency).toBe('concurrent');

    // materializeConfig accepts CLI-stripped function markers
    expect(
      materializeConfig({
        actors: {
          proxy: { onCall: '__FLAREBASE_FUNCTION__' as never, onAlarm: '__FLAREBASE_FUNCTION__' as never },
        },
      }).actors,
    ).toHaveProperty('proxy');

    // defineConfig requires real functions
    expect(() =>
      defineConfig({
        actors: { proxy: { onCall: '__FLAREBASE_FUNCTION__' as never } },
      }),
    ).toThrow(/onCall must be a function/);

    expect(() =>
      defineConfig({
        actors: { 'bad\0name': defineActor({ onCall: () => null }) },
      }),
    ).toThrow(/null bytes/);

    expect(() =>
      defineConfig({
        actors: {
          bad: {
            concurrency: 'parallel' as never,
            onCall: () => null,
          },
        },
      }),
    ).toThrow(/concurrency must be/);
  });
});

describe('createErrorResponse', () => {
  it('should create error response object', () => {
    const response = createErrorResponse(500, 'Internal server error.');
    expect(response).toEqual({ code: 500, message: 'Internal server error.' });
  });

  it('should include data when provided', () => {
    const response = createErrorResponse(400, 'Bad request.', {
      name: { code: 'required', message: 'Name is required.' },
    });

    expect(response.data?.name.code).toBe('required');
  });
});

describe('homepage and admin config', () => {
  it('accepts valid homepage modes and admin toggle', () => {
    expect(defineConfig({ homepage: { html: '<h1>Hello</h1>' } }).homepage).toEqual({
      html: '<h1>Hello</h1>',
    });
    expect(defineConfig({ homepage: { text: 'ok', status: 200, headers: { 'x-app': '1' } } }).homepage).toBeDefined();
    expect(defineConfig({ homepage: { json: { service: 'api' } } }).homepage).toBeDefined();
    expect(defineConfig({ homepage: { redirect: 'https://example.com', status: 301 } }).homepage).toBeDefined();
    expect(typeof defineConfig({ homepage: () => 'hi' }).homepage).toBe('function');
    expect(typeof defineConfig({ homepage: { handler: async () => ({ ok: true }) } }).homepage).toBe('object');
    expect(defineConfig({ admin: { enabled: false } }).admin).toEqual({ enabled: false });
  });

  it('rejects invalid homepage or admin configuration', () => {
    expect(() => defineConfig({ admin: { enabled: 'false' as never } })).toThrow(/admin\.enabled/);
    expect(() => defineConfig({ admin: [] as never })).toThrow(/admin must be an object/);
    expect(() => defineConfig({ homepage: {} })).toThrow(/exactly one/);
    expect(() => defineConfig({ homepage: { html: '<h1>Hi</h1>', text: 'Hi' } })).toThrow(/exactly one/);
    expect(() => defineConfig({ homepage: { json: ['nope'] as never } })).toThrow(/homepage\.json/);
    expect(() => defineConfig({ homepage: { redirect: '   ' } })).toThrow(/homepage\.redirect/);
    expect(() => defineConfig({ homepage: { redirect: '/home', status: 200 } })).toThrow(/3xx/);
    expect(() => defineConfig({ homepage: { html: 'ok', status: 99 } })).toThrow(/between 100 and 599/);
    expect(() => defineConfig({
      homepage: { text: 'ok', headers: { 'content-length': '2' } },
    })).toThrow(/cannot override content-length/);
  });
});

describe('hardened config & runtime helper invariants', () => {
  it('rejects traversal, reserved prefixes, queries, and control chars in frontend.mountPath', () => {
    for (const bad of ['/../../escape', '/admin', '/admin/app', '/api', '/api/v1', '/internal', '/app//sub', '/app?a=1', '/app#hash', '/app\\sub']) {
      expect(() => defineConfig({ frontend: { directory: './web/dist', mountPath: bad } }), bad).toThrow();
    }
    expect(defineConfig({ frontend: { directory: './web/dist', mountPath: '/app' } }).frontend?.mountPath).toBe('/app');
  });

  it('rejects case-insensitive auto/internal column collisions and non-object schema fields', () => {
    expect(() => defineConfig({
      database: { tables: { posts: { schema: { ID: { type: 'string' } } } } },
    })).toThrow(/conflicts with auto-field 'id'/);
    expect(() => defineConfig({
      database: { tables: { posts: { schema: { _FTS: { type: 'string' } } } } },
    })).toThrow(/reserved for internal search state/);
    expect(() => defineConfig({
      database: { tables: { posts: { schema: { broken: null as never } } } },
    })).toThrow(/must be an object or false/);
  });

  it('validates serviceKeys tier, scopes, and secretSource', () => {
    expect(() => defineConfig({
      serviceKeys: {
        keys: [{ kid: 'k1', tier: 'super' as never, scopes: ['*'], secretSource: 'inline', inlineSecret: 'abc' }],
      },
    })).toThrow(/tier must be/);
    expect(() => defineConfig({
      serviceKeys: {
        keys: [{ kid: 'k1', tier: 'scoped', scopes: 'db:table:posts:read' as never, secretSource: 'inline', inlineSecret: 'abc' }],
      },
    })).toThrow(/scopes/);
    expect(() => defineConfig({
      serviceKeys: {
        keys: [{ kid: 'k1', tier: 'root', scopes: ['*'], secretSource: 'env' as never }],
      },
    })).toThrow(/secretSource must be/);
  });

  it('validates room NaN bounds and canonical state.timers handlers', () => {
    expect(() => defineConfig({ room: { maxPlayers: Number.NaN } })).toThrow(/maxPlayers/);
    expect(() => defineConfig({ room: { rateLimit: { actions: 10, signals: 0 } } })).toThrow(/rateLimit\.signals/);
    expect(() => defineConfig({
      room: { state: { timers: { tick: 'bad' as never } } },
    })).toThrow(/timers\['tick'\]/);
    expect(() => defineConfig({
      room: { state: { timers: [] as never } },
    })).toThrow(/timers must be an object/);
  });

  it('keeps FunctionError safe against Object.prototype keys and makes matchesLiveCondition fail closed', () => {
    expect(new FunctionError('constructor', 'bad').httpStatus).toBe(400);
    expect(new FunctionError('toString', 'bad').httpStatus).toBe(400);
    expect(new FunctionError('not-found', 'missing').httpStatus).toBe(404);

    expect(matchesLiveCondition('null', 'contains', null)).toBe(false);
    expect(matchesLiveCondition('a', 'not-in', 'not-an-array')).toBe(false);
    expect(matchesLiveCondition('a', 'not in', ['b'])).toBe(true);
  });
});

describe('admin.menu', () => {
  it('resolves defaults and custom fields for app and plugin tables', () => {
    const config = defineConfig({
      database: {
        tables: {
          orders: { schema: { total: { type: 'number' } } },
          audit_logs: {},
        },
      },
      plugins: [
        {
          name: 'billing',
          pluginApiVersion: 1,
          config: {},
          tables: {
            invoices: { storage: 'do' },
          },
        },
      ],
      admin: {
        menu: [
          {
            table: 'orders',
            label: '  Orders  ',
            section: ' Commerce ',
            icon: 'shoppingBag',
            tabs: ['records', 'schema'],
          },
          { table: 'invoices' },
        ],
      },
    });

    expect(resolveAdminMenu(config)).toEqual([
      {
        kind: 'table',
        id: 'orders',
        table: 'orders',
        label: 'Orders',
        section: 'Commerce',
        icon: 'shoppingBag',
        tabs: ['records', 'schema'],
        operations: {
          create: true,
          update: true,
          delete: true,
          import: true,
          export: true,
          duplicate: false,
        },
      },
      {
        kind: 'table',
        id: 'invoices',
        table: 'invoices',
        label: 'invoices',
        icon: 'tables',
        tabs: ['records'],
        operations: {
          create: true,
          update: true,
          delete: true,
          import: true,
          export: true,
          duplicate: false,
        },
      },
    ]);
  });

  it('resolves declarative CRUD options, views, filters, actions, pages, links, extensions, and plugin menu merging', () => {
    const noop = () => ({ message: 'ok' });
    const config = defineConfig({
      database: {
        tables: {
          orders: { schema: { total: { type: 'number' }, status: { type: 'string' } } },
        },
      },
      plugins: [
        {
          name: 'billing',
          pluginApiVersion: 1,
          config: {},
          tables: {
            invoices: {},
          },
          adminMenu: [
            { table: 'orders', label: 'Plugin Orders OverrideMe' },
            { table: 'invoices', label: 'Invoices', section: 'Billing', icon: 'fileText' },
          ],
        },
      ],
      admin: {
        extensions: {
          directory: './admin-ext',
          modules: ['widgets/orders.js'],
        },
        menu: [
          {
            table: 'orders',
            label: 'Orders',
            operations: { delete: false, duplicate: true },
            columns: [
              { field: 'status', format: 'badge', badgeColors: { paid: 'success' } },
              { field: 'total', format: 'currency', currency: 'USD', width: 140 },
            ],
            hideUnspecifiedColumns: true,
            filters: [
              { field: 'status', type: 'select', options: ['pending', { label: 'Paid', value: 'paid' }] },
            ],
            views: [
              { id: 'paid', label: 'Paid Orders', filter: [['status', '==', 'paid']], sort: { field: 'total', direction: 'desc' } },
            ],
            defaultSort: { field: 'total', direction: 'desc' },
            pageSize: 50,
            actions: [
              {
                id: 'refund',
                label: 'Refund',
                scope: 'row',
                variant: 'danger',
                when: { field: 'status', equals: 'paid' },
                confirm: { title: 'Refund order?' },
                fields: [{ name: 'reason', type: 'textarea', required: true }],
                handler: noop,
              },
              {
                id: 'invoice-url',
                label: 'View Invoice',
                scope: 'row',
                href: 'https://example.com/invoices/{id}',
                openInNewTab: true,
              },
            ],
            customTabs: [
              { id: 'timeline', label: 'Timeline', module: 'widgets/orders.js', tag: 'order-timeline', props: { compact: true } },
            ],
            slots: {
              detailFooter: { tag: 'order-footer', module: 'widgets/orders.js' },
            },
            handlers: {
              list: '__FLAREBASE_FUNCTION__' as never,
            },
          },
          {
            kind: 'page',
            id: 'ops-board',
            label: 'Ops Board',
            section: 'Ops',
            icon: 'analytics',
            tag: 'ops-board',
            module: 'widgets/orders.js',
            actions: [{ id: 'sync', label: 'Sync', handler: noop }],
          },
          {
            kind: 'link',
            id: 'docs-link',
            label: 'External Docs',
            href: 'https://docs.example.com',
            openInNewTab: true,
          },
        ],
      },
    });

    const menu = resolveAdminMenu(config);
    expect(menu).toHaveLength(4);
    expect(menu[0]).toMatchObject({
      kind: 'table',
      id: 'orders',
      label: 'Orders',
      operations: { create: true, update: true, delete: false, import: true, export: true, duplicate: true },
      hideUnspecifiedColumns: true,
      pageSize: 50,
      filters: [{ field: 'status', label: 'status', type: 'select', operator: '==', options: [{ label: 'pending', value: 'pending' }, { label: 'Paid', value: 'paid' }] }],
      views: [{ id: 'paid', label: 'Paid Orders', filter: [['status', '==', 'paid']], sort: { field: 'total', direction: 'desc' } }],
      defaultSort: { field: 'total', direction: 'desc' },
    });
    const ordersMenu = menu[0];
    if (ordersMenu.kind === 'table') {
      expect(ordersMenu.actions?.[0]).toMatchObject({ id: 'refund', hasHandler: true });
      expect('handler' in (ordersMenu.actions?.[0] ?? {})).toBe(false);
      expect('handlers' in ordersMenu).toBe(false);
    }
    expect(menu[1]).toMatchObject({ kind: 'page', id: 'ops-board', tag: 'ops-board', actions: [{ id: 'sync', scope: 'page', hasHandler: true }] });
    expect(menu[2]).toMatchObject({ kind: 'link', id: 'docs-link', href: 'https://docs.example.com', openInNewTab: true });
    expect(menu[3]).toMatchObject({ kind: 'table', id: 'invoices', label: 'Invoices', section: 'Billing' });
  });

  it('rejects invalid extensions, URLs, tags, actions, tabs, and duplicate plugin ids', () => {
    const baseTables = { orders: {} };

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ kind: 'link', label: 'Bad', href: 'javascript:alert(1)' }] },
    })).toThrow(/must start with/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ kind: 'page', id: 'bad-frame', label: 'Bad Frame', iframeSrc: 'http://evil.example/x' }] },
    })).toThrow(/https:\/\/ URL/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ kind: 'page', id: 'bad-tag', label: 'Bad Tag', tag: 'div' }] },
    })).toThrow(/custom element tag/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: {
        extensions: { directory: './ext' },
        menu: [{ kind: 'page', id: 'bad-mod', label: 'Bad Mod', tag: 'my-widget', module: '../secret.js' }],
      },
    })).toThrow(/path segments/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ kind: 'page', id: 'no-dir', label: 'No Dir', tag: 'my-widget', module: 'widget.js' }] },
    })).toThrow(/admin\.extensions\.directory/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: {
        menu: [{
          table: 'orders',
          actions: [{ id: 'bad', label: 'Bad', handler: () => {}, href: '/x' }],
        }],
      },
    })).toThrow(/exactly one of 'handler' or 'href'/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: {
        menu: [{
          table: 'orders',
          customTabs: [{ id: 'records', label: 'Dup', iframeSrc: '/embed' }],
        }],
      },
    })).toThrow(/collides with a built-in table tab/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      plugins: [
        { name: 'p1', pluginApiVersion: 1, config: {}, adminMenu: [{ kind: 'link', id: 'shared', label: 'A', href: '/a' }] },
        { name: 'p2', pluginApiVersion: 1, config: {}, adminMenu: [{ kind: 'link', id: 'shared', label: 'B', href: '/b' }] },
      ],
    })).toThrow(/already registered by another plugin/);
  });

  it('rejects invalid admin.menu definitions', () => {
    const baseTables = { orders: {}, products: {} };

    expect(() => defineConfig({ admin: null as never })).toThrow(/admin must be an object/);
    expect(() => defineConfig({ admin: { enabled: 'yes' as never } })).toThrow(/admin\.enabled must be a boolean/);
    expect(() => defineConfig({ admin: { menu: {} as never } })).toThrow(/admin\.menu must be an array/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [null as never] },
    })).toThrow(/admin\.menu\[0\] must be an object/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'missing' }] },
    })).toThrow(/is not declared in database\.tables or plugins/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: ' orders ' }] },
    })).toThrow(/without surrounding whitespace/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders' }, { table: 'Orders' }] },
    })).toThrow(/not declared|already registered/);
    expect(() => defineConfig({
      database: { tables: { orders: {} } },
      admin: { menu: [{ table: 'orders' }, { table: 'orders' }] },
    })).toThrow(/already registered in admin\.menu/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', label: '   ' }] },
    })).toThrow(/between 1 and 40 characters/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', label: 'x'.repeat(41) }] },
    })).toThrow(/between 1 and 40 characters/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', section: 'bad\nname' }] },
    })).toThrow(/control characters/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', icon: '<svg>' as never }] },
    })).toThrow(/admin\.menu\[0\]\.icon must be one of/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', tabs: [] }] },
    })).toThrow(/must be a non-empty array/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', tabs: ['records', 'records'] }] },
    })).toThrow(/duplicate tab 'records'/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', tabs: ['invalid' as never] }] },
    })).toThrow(/admin\.menu\[0\]\.tabs\[0\] must be one of/);
  });

  it('rejects case-insensitive duplicate table names in admin.menu', () => {
    expect(() => resolveAdminMenu({
      database: { tables: { orders: {}, Orders: {} } },
      admin: { menu: [{ table: 'orders' }, { table: 'Orders' }] },
    })).toThrow(/duplicate business table|already registered/);
  });

  it('supports builtinSection on table, page, link, and plugin admin menu items and rejects invalid combinations', () => {
    const baseTables = { user_prefs: {}, audit_logs: {} };
    const cfg = defineConfig({
      database: { tables: baseTables },
      admin: {
        menu: [
          { table: 'user_prefs', label: 'User Prefs', builtinSection: 'auth' },
          { kind: 'page', id: 'ops-status', label: 'Ops Status', builtinSection: 'monitoring', iframeSrc: '/status' },
          { kind: 'link', id: 'ext-runbook', label: 'Runbook', href: 'https://example.com/runbook', builtinSection: 'system', openInNewTab: true },
        ],
      },
      plugins: [
        {
          name: 'audit',
          pluginApiVersion: 1,
          config: {},
          adminMenu: [
            { table: 'audit_logs', label: 'Audit Logs', builtinSection: 'monitoring' },
          ],
        },
      ],
    });

    const menu = resolveAdminMenu(cfg);
    expect(menu[0]).toMatchObject({ kind: 'table', id: 'user_prefs', builtinSection: 'auth' });
    expect(menu[1]).toMatchObject({ kind: 'page', id: 'ops-status', builtinSection: 'monitoring' });
    expect(menu[2]).toMatchObject({ kind: 'link', id: 'ext-runbook', builtinSection: 'system' });
    expect(menu[3]).toMatchObject({ kind: 'table', id: 'audit_logs', builtinSection: 'monitoring' });

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'user_prefs', builtinSection: 'unknown' as never }] },
    })).toThrow(/admin\.menu\[0\]\.builtinSection must be one of/);

    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'user_prefs', section: 'Custom', builtinSection: 'auth' }] },
    })).toThrow(/cannot specify both 'section' and 'builtinSection'/);
  });

  it('validates and resolves admin.i18n and LocalizedString values', () => {
    const baseTables = { orders: {} };
    expect(resolveAdminI18n({})).toEqual({ locales: ['en', 'zh-CN'], messages: {} });

    const cfg = defineConfig({
      database: { tables: baseTables },
      admin: {
        i18n: {
          defaultLocale: 'zh-CN',
          locales: ['en', 'zh-CN', 'ja'],
          messages: {
            'zh-CN': { 'ops.orders': '订单运营' },
            en: { 'ops.orders': 'Order Ops' },
          },
        },
        menu: [
          {
            id: 'orders-ops',
            table: 'orders',
            label: { en: 'Orders', 'zh-CN': '订单' },
            section: { en: 'Business', 'zh-CN': '业务' },
            columns: [{ field: 'id', label: { en: 'Order ID', 'zh-CN': '订单编号' } }],
            actions: [
              {
                id: 'approve',
                label: { en: 'Approve', 'zh-CN': '审核通过' },
                handler: () => ({ message: { en: 'Done', 'zh-CN': '完成' } }),
                confirm: { title: { en: 'Confirm?', 'zh-CN': '确认审核？' }, confirmLabel: { en: 'Yes', 'zh-CN': '确定' } },
                fields: [{ name: 'note', label: { en: 'Note', 'zh-CN': '备注' }, placeholder: { en: 'Reason', 'zh-CN': '原因' } }],
              },
            ],
          },
        ],
      },
    });
    expect(resolveAdminI18n(cfg)).toEqual({
      defaultLocale: 'zh-CN',
      locales: ['en', 'zh-CN', 'ja'],
      messages: {
        'zh-CN': { 'ops.orders': '订单运营' },
        en: { 'ops.orders': 'Order Ops' },
      },
    });
    expect(resolveAdminMenu(cfg)[0]).toMatchObject({
      label: { en: 'Orders', 'zh-CN': '订单' },
      section: { en: 'Business', 'zh-CN': '业务' },
    });

    expect(resolveLocalizedString('Plain', 'zh-CN')).toBe('Plain');
    expect(resolveLocalizedString({ en: 'Orders', 'zh-CN': '订单' }, 'zh-CN')).toBe('订单');
    expect(resolveLocalizedString({ en: 'Orders', 'zh-CN': '订单' }, 'zh-cn')).toBe('订单');
    expect(resolveLocalizedString({ en: 'Orders', 'zh-CN': '订单' }, 'zh')).toBe('订单');
    expect(resolveLocalizedString({ en: 'Orders', zh: '订单' }, 'zh-CN')).toBe('订单');
    expect(resolveLocalizedString({ en: 'Orders', fr: 'Commandes' }, 'fr-CA')).toBe('Commandes');
    expect(resolveLocalizedString({ en: 'Orders', ja: '注文' }, 'de-DE', 'ja')).toBe('注文');
    expect(resolveLocalizedString({ en: 'Orders' }, 'de-DE')).toBe('Orders');
    expect(resolveLocalizedString({ ja: '注文' }, 'de-DE')).toBe('注文');
    expect(resolveLocalizedString(undefined, 'en')).toBeUndefined();

    expect(() => defineConfig({ admin: { i18n: { defaultLocale: 'bad_locale!' } } })).toThrow(/defaultLocale/);
    expect(() => defineConfig({ admin: { i18n: { locales: [] } } })).toThrow(/non-empty array/);
    expect(() => defineConfig({ admin: { i18n: { messages: { en: { bad: 'line\nbreak' } } } } })).toThrow(/control characters/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', label: {} }] },
    })).toThrow(/non-empty string or locale map/);
    expect(() => defineConfig({
      database: { tables: baseTables },
      admin: { menu: [{ table: 'orders', label: { en: 'Orders', 'bad locale': 'x' } }] },
    })).toThrow(/locale/);
  });

  it('validates serviceKeys.keys constraints and homepage.redirect URL safety', () => {
    expect(() => defineConfig({
      serviceKeys: {
        keys: [{
          kid: 'badexp',
          tier: 'root',
          secretSource: 'inline',
          inlineSecret: 'jb_badexp_secret',
          constraints: { expiresAt: 'not-a-date' },
        }],
      },
    })).toThrow(/expiresAt/);

    expect(() => defineConfig({
      serviceKeys: {
        keys: [{
          kid: 'badcidr',
          tier: 'root',
          secretSource: 'inline',
          inlineSecret: 'jb_badcidr_secret',
          constraints: { ipCidr: ['not-a-cidr'] },
        }],
      },
    })).toThrow(/ipCidr/);

    expect(() => defineConfig({
      serviceKeys: {
        keys: [{
          kid: 'badenv',
          tier: 'root',
          secretSource: 'inline',
          inlineSecret: 'jb_badenv_secret',
          constraints: { env: [] },
        }],
      },
    })).toThrow(/env/);

    expect(() => defineConfig({
      serviceKeys: {
        keys: [{
          kid: 'unknown',
          tier: 'root',
          secretSource: 'inline',
          inlineSecret: 'jb_unknown_secret',
          constraints: { foo: 'bar' } as never,
        }],
      },
    })).toThrow(/unsupported constraint/);

    expect(() => defineConfig({
      serviceKeys: { keys: 'invalid' as never },
    })).toThrow(/must be an array/);

    expect(() => defineConfig({
      homepage: { redirect: 'javascript:alert(1)' },
    })).toThrow(/homepage\.redirect/);

    expect(() => defineConfig({
      homepage: { redirect: '/\\evil.com' },
    })).toThrow(/backslashes/);

    expect(() => defineConfig({
      homepage: { redirect: '//evil.com' },
    })).toThrow(/protocol-relative/);

    expect(() => defineConfig({
      homepage: { redirect: 'https://example.com/welcome' },
    })).not.toThrow();

    expect(() => defineConfig({
      homepage: { redirect: '/dashboard' },
    })).not.toThrow();

    expect(() => defineConfig({
      admin: { menu: [{ kind: 'link', label: 'Bad', href: '/\\evil.com' }] },
    })).toThrow(/backslashes/);
  });
});

