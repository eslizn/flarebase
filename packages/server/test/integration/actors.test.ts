import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { defineActor, FunctionError } from '@flarebase/shared';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';
import { buildFunctionContext } from '../../src/lib/functions.js';
import { actorObjectName } from '../../src/lib/actor-transport.js';
import type { Env } from '../../src/types.js';

describe('ActorDO integration (vitest-pool-workers)', () => {
  it('runs inline keyed actors with native DO SQLite, storage, memory reuse, and real DO alarms', async () => {
    await SELF.fetch('http://localhost/api/health');
    const originalConfig = parseConfig();
    const actorName = `itest-actor-${crypto.randomUUID().slice(0, 8)}`;
    const actorKey = `key-${crypto.randomUUID().slice(0, 8)}`;

    const nextConfig = {
      ...originalConfig,
      actors: {
        ...(originalConfig.actors ?? {}),
        [actorName]: defineActor<{ hits?: number }>({
          async onCall(ctx, method, payload) {
            if (method === 'record') {
              ctx.memory.hits = (ctx.memory.hits ?? 0) + 1;
              ctx.sql.exec('CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL)');
              ctx.sql.exec('INSERT INTO events (tag) VALUES (?)', String(payload));
              await ctx.storage.put('latest', String(payload));
              const rows = ctx.sql.exec<{ tag: string }>('SELECT tag FROM events ORDER BY id ASC').toArray();
              return {
                hits: ctx.memory.hits,
                tags: rows.map((r) => r.tag),
                latest: await ctx.storage.get('latest'),
              };
            }
            if (method === 'schedule-alarm') {
              await ctx.alarm.set(Date.now() + 60_000);
              return { alarm: await ctx.alarm.get() };
            }
            if (method === 'get-alarm-log') {
              return {
                fired: await ctx.storage.get('alarmFired'),
                alarm: await ctx.alarm.get(),
              };
            }
            if (method === 'throw-fn') {
              throw new FunctionError('invalid-argument', 'Rejected by actor', { key: ctx.key });
            }
            return null;
          },
          async onAlarm(ctx, info) {
            await ctx.storage.put('alarmFired', {
              name: ctx.name,
              key: ctx.key,
              isRetry: info.isRetry,
              retryCount: info.retryCount,
            });
          },
        }),
      },
    };

    setConfig(nextConfig);
    try {
      const workerEnv = env as unknown as Env;
      const fnCtx = buildFunctionContext({
        request: new Request('http://localhost/api/functions/test-actor'),
        auth: null,
        config: nextConfig,
        env: workerEnv,
      });

      const first = await fnCtx.admin.actor(actorName).id(actorKey).call<{
        hits: number;
        tags: string[];
        latest: string;
      }>('record', 'one');
      expect(first).toEqual({ hits: 1, tags: ['one'], latest: 'one' });

      const second = await fnCtx.admin.actor(actorName).id(actorKey).call<{
        hits: number;
        tags: string[];
        latest: string;
      }>('record', 'two');
      expect(second).toEqual({ hits: 2, tags: ['one', 'two'], latest: 'two' });

      const sched = await fnCtx.admin.actor(actorName).id(actorKey).call<{ alarm: number | null }>('schedule-alarm');
      expect(typeof sched.alarm).toBe('number');

      const stub = workerEnv.ACTORS!.get(
        workerEnv.ACTORS!.idFromName(actorObjectName(actorName, actorKey)),
      );
      const alarmRan = await runDurableObjectAlarm(stub);
      expect(alarmRan).toBe(true);

      const alarmState = await fnCtx.admin.actor(actorName).id(actorKey).call<{
        fired: { name: string; key: string; isRetry: boolean; retryCount: number };
        alarm: number | null;
      }>('get-alarm-log');
      expect(alarmState.fired).toEqual({
        name: actorName,
        key: actorKey,
        isRetry: false,
        retryCount: 0,
      });
      expect(alarmState.alarm).toBeNull();

      await expect(fnCtx.admin.actor(actorName).id(actorKey).call('throw-fn')).rejects.toMatchObject({
        code: 'invalid-argument',
        httpStatus: 400,
        details: { key: actorKey },
      });
    } finally {
      setConfig(originalConfig);
    }
  });
});
