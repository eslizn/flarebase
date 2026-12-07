import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineActor, defineConfig, FlareBaseError, FunctionError } from '@flarebase/shared';
import type { FlareBaseConfig } from '@flarebase/shared';
import type { Env } from '../types.js';
import {
  actorObjectName,
  createActorProxy,
  deserializeActorError,
  MAX_ACTOR_CALL_DEPTH,
  serializeActorError,
} from '../lib/actor-transport.js';
import { buildFunctionContext, buildRoomHandlerContext } from '../lib/functions.js';
import { setConfig } from '../lib/runtime-config.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject<E = unknown> {
    protected readonly ctx: unknown;
    protected readonly env: E;
    constructor(ctx: unknown, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('../lib/runtime-startup.js', () => ({
  ensureServerStartup: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  setConfig({});
  vi.restoreAllMocks();
});

function toSqlValue(value: unknown): string | number | bigint | Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) {
    return value;
  }
  return JSON.stringify(value);
}

/** Persistent backing store simulating a single SQLite DO across evictions. */
function createDurableStorageFixture() {
  const sqlite = new DatabaseSync(':memory:');
  const kv = new Map<string, unknown>();
  let alarmTime: number | null = null;

  const sql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = sqlite.prepare(query);
      const params = bindings.map(toSqlValue);
      const trimmed = query.trim().toUpperCase();
      const returnsRows = trimmed.startsWith('SELECT')
        || trimmed.startsWith('PRAGMA')
        || trimmed.startsWith('WITH')
        || /\bRETURNING\b/i.test(query);
      let rows: T[] = [];
      let rowsWritten = 0;
      if (returnsRows) {
        rows = (stmt.all(...params) as Record<string, unknown>[]).map((r) => ({ ...r })) as T[];
      } else {
        const info = stmt.run(...params);
        rowsWritten = Number(info.changes ?? 0);
      }
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
          return rows[0];
        },
        *raw() {
          for (const row of rows) {
            yield Object.values(row as Record<string, unknown>);
          }
        },
        [Symbol.iterator]() {
          return rows[Symbol.iterator]();
        },
        columnNames: rows[0] ? Object.keys(rows[0] as Record<string, unknown>) : [],
        rowsRead: rows.length,
        rowsWritten,
      };
    },
    get databaseSize() {
      return 4096;
    },
  };

  const storage = {
    sql,
    async get<T = unknown>(keyOrKeys: string | string[]) {
      if (Array.isArray(keyOrKeys)) {
        const result = new Map<string, T>();
        for (const k of keyOrKeys) {
          if (kv.has(k)) result.set(k, kv.get(k) as T);
        }
        return result;
      }
      return kv.get(keyOrKeys) as T | undefined;
    },
    async put(keyOrEntries: string | Record<string, unknown>, value?: unknown) {
      if (typeof keyOrEntries === 'string') {
        kv.set(keyOrEntries, value);
      } else {
        for (const [k, v] of Object.entries(keyOrEntries)) {
          kv.set(k, v);
        }
      }
    },
    async delete(keyOrKeys: string | string[]) {
      if (Array.isArray(keyOrKeys)) {
        let count = 0;
        for (const k of keyOrKeys) {
          if (kv.delete(k)) count += 1;
        }
        return count;
      }
      return kv.delete(keyOrKeys);
    },
    async deleteAll() {
      kv.clear();
    },
    async list<T = unknown>(options?: { prefix?: string; limit?: number }) {
      const result = new Map<string, T>();
      const keys = [...kv.keys()].sort();
      for (const key of keys) {
        if (options?.prefix && !key.startsWith(options.prefix)) continue;
        result.set(key, kv.get(key) as T);
        if (options?.limit && result.size >= options.limit) break;
      }
      return result;
    },
    async getAlarm() {
      return alarmTime;
    },
    async setAlarm(time: number | Date) {
      alarmTime = time instanceof Date ? time.getTime() : time;
    },
    async deleteAlarm() {
      alarmTime = null;
    },
    transactionSync<T>(closure: () => T): T {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const res = closure();
        sqlite.exec('COMMIT');
        return res;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async transaction<T>(closure: (txn: unknown) => Promise<T>): Promise<T> {
      return closure(storage);
    },
    async sync() {},
  };

  return { storage, getAlarmTime: () => alarmTime };
}

/** Build an in-memory DurableObjectNamespace wired to real ActorDO instances. */
async function createActorNamespace(config: FlareBaseConfig) {
  const { ActorDO } = await import('../durable-objects/actor-do.js');
  setConfig(config);

  const backingStores = new Map<string, ReturnType<typeof createDurableStorageFixture>>();
  const instances = new Map<string, InstanceType<typeof ActorDO>>();
  const waitUntilTasks: Promise<unknown>[] = [];

  const env = {} as Env;
  const namespace = {
    idFromName(name: string) {
      return { toString: () => `do:${name}` } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const idStr = id.toString();
      const getOrCreateInstance = () => {
        let backing = backingStores.get(idStr);
        if (!backing) {
          backing = createDurableStorageFixture();
          backingStores.set(idStr, backing);
        }
        let instance = instances.get(idStr);
        if (!instance) {
          const state = {
            id,
            storage: backing.storage,
            waitUntil: (promise: Promise<unknown>) => {
              waitUntilTasks.push(promise);
            },
          } as unknown as DurableObjectState;
          instance = new ActorDO(state, env);
          instances.set(idStr, instance);
        }
        return instance;
      };

      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(String(input), init);
          return getOrCreateInstance().fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  env.ACTORS = namespace;

  return {
    env,
    namespace,
    waitUntilTasks,
    /** Drop in-memory ActorDO instance while preserving SQLite + KV + alarm state (simulates DO eviction). */
    evict(name: string, key: string) {
      const idStr = namespace.idFromName(actorObjectName(name, key)).toString();
      instances.delete(idStr);
    },
    /** Invoke alarm() on the (possibly freshly rehydrated) ActorDO instance. */
    async triggerAlarm(name: string, key: string, info = { retryCount: 0, isRetry: false }) {
      const id = namespace.idFromName(actorObjectName(name, key));
      const idStr = id.toString();
      let backing = backingStores.get(idStr);
      if (!backing) {
        backing = createDurableStorageFixture();
        backingStores.set(idStr, backing);
      }
      let instance = instances.get(idStr);
      if (!instance) {
        const state = {
          id,
          storage: backing.storage,
          waitUntil: (promise: Promise<unknown>) => {
            waitUntilTasks.push(promise);
          },
        } as unknown as DurableObjectState;
        instance = new ActorDO(state, env);
        instances.set(idStr, instance);
      }
      await instance.alarm(info);
    },
  };
}

describe('actor-transport helpers & error serialization', () => {
  it('generates injective actor DO names and round-trips FunctionError, FlareBaseError, and Error', () => {
    expect(MAX_ACTOR_CALL_DEPTH).toBe(16);
    expect(actorObjectName('proxy', 'a:b')).not.toBe(actorObjectName('proxy:a', 'b'));

    const fnErr = new FunctionError('already-exists', 'Already active', { reason: 'dup' });
    const serFn = serializeActorError(fnErr);
    expect(serFn.status).toBe(409);
    const desFn = deserializeActorError(serFn.status, serFn.body);
    expect(desFn).toBeInstanceOf(FunctionError);
    expect((desFn as FunctionError).code).toBe('already-exists');
    expect((desFn as FunctionError).httpStatus).toBe(409);
    expect((desFn as FunctionError).details).toEqual({ reason: 'dup' });

    const fbErr = new FlareBaseError(403, 'Denied', undefined, 'forbidden');
    const serFb = serializeActorError(fbErr);
    const desFb = deserializeActorError(serFb.status, serFb.body);
    expect(desFb).toBeInstanceOf(FlareBaseError);
    expect((desFb as FlareBaseError).code).toBe(403);
    expect((desFb as FlareBaseError).slug).toBe('forbidden');

    const stdErr = new TypeError('Bad payload');
    const serStd = serializeActorError(stdErr);
    const desStd = deserializeActorError(serStd.status, serStd.body);
    expect(desStd.name).toBe('TypeError');
    expect(desStd.message).toBe('Bad payload');
  });

  it('rejects unknown actors, invalid keys, missing binding, and excessive callDepth', async () => {
    expect(() => createActorProxy({ name: 'missing', config: {} })).toThrow(/not registered/);

    const config = defineConfig({
      actors: {
        echo: defineActor({
          onCall(_ctx, _method, payload) {
            return payload;
          },
        }),
      },
    });

    expect(() => createActorProxy({ name: 'echo', config }).id('')).toThrow(/non-empty string/);
    await expect(
      createActorProxy({ name: 'echo', config, env: {} as Env }).id('k1').call('ping'),
    ).rejects.toMatchObject({ code: 500, slug: 'actor-not-configured' });

    await expect(
      createActorProxy({ name: 'echo', config, callDepth: MAX_ACTOR_CALL_DEPTH }).id('k1').call('ping'),
    ).rejects.toMatchObject({ code: 508, slug: 'call-depth-exceeded' });
  });
});

describe('ActorDO lifecycle, memory, native sql/storage, serial queue, and cold alarm recovery', () => {
  it('persists ctx.memory across warm calls, isolates keys, and exposes native ctx.sql & ctx.storage', async () => {
    const config = defineConfig({
      actors: {
        worker: defineActor<{ count?: number }>({
          async onCall(ctx, method, payload) {
            if (method === 'bump') {
              ctx.memory.count = (ctx.memory.count ?? 0) + 1;
              ctx.sql.exec('CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL)');
              ctx.sql.exec('INSERT INTO log (note) VALUES (?)', String(payload ?? ''));
              await ctx.storage.put('lastNote', payload);
              const rows = ctx.sql.exec<{ note: string }>('SELECT note FROM log ORDER BY id ASC').toArray();
              return {
                name: ctx.name,
                key: ctx.key,
                memCount: ctx.memory.count,
                sqlNotes: rows.map((r) => r.note),
                kvLast: await ctx.storage.get('lastNote'),
              };
            }
            if (method === 'fail-fn') {
              throw new FunctionError('invalid-argument', 'Invalid arg', { field: 'x' });
            }
            return null;
          },
        }),
      },
    });

    const harness = await createActorNamespace(config);
    const fnCtx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/run'),
      auth: null,
      config,
      env: harness.env,
    });

    const first = await fnCtx.admin.actor('worker').id('acct-1').call<{
      name: string;
      key: string;
      memCount: number;
      sqlNotes: string[];
      kvLast: unknown;
    }>('bump', 'hello');
    expect(first).toEqual({
      name: 'worker',
      key: 'acct-1',
      memCount: 1,
      sqlNotes: ['hello'],
      kvLast: 'hello',
    });

    const second = await fnCtx.admin.actor('worker').id('acct-1').call<{
      memCount: number;
      sqlNotes: string[];
    }>('bump', 'world');
    expect(second.memCount).toBe(2);
    expect(second.sqlNotes).toEqual(['hello', 'world']);

    // Different key is fully isolated
    const otherKey = await fnCtx.admin.actor('worker').id('acct-2').call<{
      key: string;
      memCount: number;
      sqlNotes: string[];
    }>('bump', 'other');
    expect(otherKey.key).toBe('acct-2');
    expect(otherKey.memCount).toBe(1);
    expect(otherKey.sqlNotes).toEqual(['other']);

    // RoomHandlerContext also exposes admin.actor()
    const roomCtx = buildRoomHandlerContext({ env: harness.env, config });
    const viaRoom = await roomCtx.admin.actor('worker').id('acct-1').call<{ memCount: number }>('bump', 'from-room');
    expect(viaRoom.memCount).toBe(3);

    // FunctionError propagates with code/status/details intact
    await expect(fnCtx.admin.actor('worker').id('acct-1').call('fail-fn')).rejects.toMatchObject({
      code: 'invalid-argument',
      httpStatus: 400,
      details: { field: 'x' },
    });
  });

  it('serializes overlapping onCall and onAlarm calls in default serial mode and allows interleaving in concurrent mode', async () => {
    const serialTimeline: string[] = [];
    const concurrentTimeline: string[] = [];
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });

    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const config = defineConfig({
      actors: {
        serialActor: defineActor({
          async onCall(_ctx, method) {
            serialTimeline.push(`start:${method}`);
            if (method === 'a') markAStarted();
            await delay(25);
            serialTimeline.push(`end:${method}`);
            return method;
          },
          async onAlarm() {
            serialTimeline.push('start:alarm');
            await delay(15);
            serialTimeline.push('end:alarm');
          },
        }),
        concurrentActor: defineActor({
          concurrency: 'concurrent',
          async onCall(_ctx, method) {
            concurrentTimeline.push(`start:${method}`);
            await delay(25);
            concurrentTimeline.push(`end:${method}`);
            return method;
          },
        }),
      },
    });

    const harness = await createActorNamespace(config);
    const fnCtx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/queue'),
      auth: null,
      config,
      env: harness.env,
    });

    // Seed metadata first so alarm has identity
    await fnCtx.admin.actor('serialActor').id('k1').call('init');
    serialTimeline.length = 0;

    // Start `a` first, then fire alarm + `b` while `a` is mid-flight
    const callA = fnCtx.admin.actor('serialActor').id('k1').call('a');
    await aStarted;
    const alarmRun = harness.triggerAlarm('serialActor', 'k1');
    const callB = fnCtx.admin.actor('serialActor').id('k1').call('b');
    await Promise.all([callA, alarmRun, callB]);

    // `a` must complete before either alarm or `b` begins, and no two tasks may interleave
    expect(serialTimeline.slice(0, 2)).toEqual(['start:a', 'end:a']);
    for (let i = 0; i < serialTimeline.length; i += 2) {
      const startTag = serialTimeline[i];
      const endTag = serialTimeline[i + 1];
      expect(startTag.startsWith('start:')).toBe(true);
      expect(endTag).toBe(`end:${startTag.slice('start:'.length)}`);
    }
    expect(serialTimeline).toHaveLength(6);

    await Promise.all([
      fnCtx.admin.actor('concurrentActor').id('k1').call('c1'),
      fnCtx.admin.actor('concurrentActor').id('k1').call('c2'),
    ]);
    expect(concurrentTimeline.slice(0, 2)).toEqual(['start:c1', 'start:c2']);
  });

  it('recovers actor identity from _flarebase_actor_meta on cold alarm() wakeup after eviction', async () => {
    const alarmEvents: Array<{ name: string; key: string; retryCount: number; isRetry: boolean; persisted: string | undefined }> = [];

    const config = defineConfig({
      actors: {
        scheduler: defineActor<{ warm?: boolean }>({
          async onCall(ctx, method, payload) {
            if (method === 'schedule') {
              ctx.memory.warm = true;
              await ctx.storage.put('job', String(payload));
              const when = Date.now() + 5000;
              await ctx.alarm.set(when);
              return { scheduledAt: await ctx.alarm.get() };
            }
            if (method === 'status') {
              return {
                warm: Boolean(ctx.memory.warm),
                job: await ctx.storage.get('job'),
                ran: await ctx.storage.get('ran'),
              };
            }
            return null;
          },
          async onAlarm(ctx, info) {
            const persisted = await ctx.storage.get<string>('job');
            alarmEvents.push({
              name: ctx.name,
              key: ctx.key,
              retryCount: info.retryCount,
              isRetry: info.isRetry,
              persisted,
            });
            await ctx.storage.put('ran', `${ctx.name}:${ctx.key}:${persisted}`);
          },
        }),
      },
    });

    const harness = await createActorNamespace(config);
    const fnCtx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/sched'),
      auth: null,
      config,
      env: harness.env,
    });

    const res = await fnCtx.admin.actor('scheduler').id('device-42').call<{ scheduledAt: number | null }>('schedule', 'turn-off');
    expect(typeof res.scheduledAt).toBe('number');

    // Simulate full DO eviction before alarm fires!
    harness.evict('scheduler', 'device-42');

    // Cold alarm wakeup (no fetch() called on the new instance)
    await harness.triggerAlarm('scheduler', 'device-42', { retryCount: 1, isRetry: true });

    expect(alarmEvents).toEqual([
      {
        name: 'scheduler',
        key: 'device-42',
        retryCount: 1,
        isRetry: true,
        persisted: 'turn-off',
      },
    ]);

    const status = await fnCtx.admin.actor('scheduler').id('device-42').call<{
      warm: boolean;
      job: unknown;
      ran: unknown;
    }>('status');
    expect(status).toEqual({
      warm: false, // memory reset across eviction
      job: 'turn-off',
      ran: 'scheduler:device-42:turn-off',
    });
  });

  it('rejects re-entrant calls into the same serial actor instance without deadlocking', async () => {
    const config = defineConfig({
      actors: {
        serialSelf: defineActor({
          async onCall(ctx, method) {
            if (method === 'reenter') {
              return ctx.admin.actor('serialSelf').id(ctx.key).call('inner');
            }
            return 'ok';
          },
        }),
      },
    });

    const harness = await createActorNamespace(config);
    const fnCtx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/reenter'),
      auth: null,
      config,
      env: harness.env,
    });

    await expect(fnCtx.admin.actor('serialSelf').id('same').call('reenter')).rejects.toMatchObject({
      code: 508,
      slug: 'actor-reentrant-deadlock',
    });
  });

  it('guards against recursive actor-to-actor call loops beyond MAX_ACTOR_CALL_DEPTH', async () => {
    const config = defineConfig({
      actors: {
        looper: defineActor({
          concurrency: 'concurrent',
          async onCall(ctx, method) {
            if (method === 'loop') {
              return ctx.admin.actor('looper').id(ctx.key).call('loop');
            }
            return 'ok';
          },
        }),
      },
    });

    const harness = await createActorNamespace(config);
    const fnCtx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/loop'),
      auth: null,
      config,
      env: harness.env,
    });

    await expect(fnCtx.admin.actor('looper').id('self').call('loop')).rejects.toMatchObject({
      code: 508,
      slug: 'call-depth-exceeded',
    });
  });
});
