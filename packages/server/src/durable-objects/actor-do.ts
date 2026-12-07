import { DurableObject } from 'cloudflare:workers';
import {
  FlareBaseError,
  type ActorAdminContext,
  type ActorAlarmApi,
  type ActorAlarmInfo,
  type ActorConcurrencyMode,
  type ActorContext,
  type DurableObjectStorageLike,
  type FlareBaseConfig,
  type SqlStorageLike,
} from '@flarebase/shared';
import type { Env } from '../types.js';
import {
  actorObjectName,
  MAX_ACTOR_CALL_DEPTH,
  serializeActorError,
  type ActorCallRequest,
} from '../lib/actor-transport.js';
import { buildFunctionContext } from '../lib/functions.js';
import { parseConfig } from '../lib/runtime-config.js';
import { ensureServerStartup } from '../lib/runtime-startup.js';
import { resolveRootServiceKey } from '../lib/service-key.js';

const ACTOR_META_TABLE = '_flarebase_actor_meta';

/**
 * Generic keyed stateful Actor Durable Object (SQLite-backed).
 *
 * Looks up inline actor definitions from `parseConfig(env).actors[name]`.
 * Persists `(name, key)` into `_flarebase_actor_meta` on first call so cold
 * `alarm()` wakeups reliably recover actor identity even after DO eviction.
 */
export class ActorDO extends DurableObject<Env> {
  private readonly memory: Record<string, unknown> = {};
  private tail: Promise<void> = Promise.resolve();
  private metaReady = false;
  private identity: { name: string; key: string } | null = null;

  private ensureMetaTable(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${ACTOR_META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    );
  }

  private persistIdentity(name: string, key: string): void {
    if (this.metaReady && this.identity?.name === name && this.identity?.key === key) {
      return;
    }
    this.ensureMetaTable();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO ${ACTOR_META_TABLE} (key, value) VALUES ('name', ?)`,
      name,
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO ${ACTOR_META_TABLE} (key, value) VALUES ('key', ?)`,
      key,
    );
    this.identity = { name, key };
    this.metaReady = true;
  }

  private loadIdentity(): { name: string; key: string } | null {
    if (this.identity) {
      return this.identity;
    }
    this.ensureMetaTable();
    const rows = this.ctx.storage.sql
      .exec<{ key: string; value: string }>(
        `SELECT key, value FROM ${ACTOR_META_TABLE} WHERE key IN ('name', 'key')`,
      )
      .toArray();
    let name: string | undefined;
    let key: string | undefined;
    for (const row of rows) {
      if (row.key === 'name' && typeof row.value === 'string') name = row.value;
      if (row.key === 'key' && typeof row.value === 'string') key = row.value;
    }
    if (!name || !key) {
      return null;
    }
    this.identity = { name, key };
    this.metaReady = true;
    return this.identity;
  }

  private enqueue<T>(concurrency: ActorConcurrencyMode, task: () => Promise<T>): Promise<T> {
    if (concurrency === 'concurrent') {
      return task();
    }
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private buildContext(
    name: string,
    key: string,
    config: FlareBaseConfig,
    callDepth: number,
    actorCallChain: readonly string[],
  ): ActorContext {
    const fnCtx = buildFunctionContext({
      request: new Request('http://internal/actor', { method: 'POST' }),
      auth: null,
      config,
      env: this.env,
      executionCtx: { waitUntil: (promise) => this.ctx.waitUntil(promise) },
      serviceKey: resolveRootServiceKey(config, this.env),
      callDepth,
      actorCallChain,
    });

    const storage = this.ctx.storage;
    const alarm: ActorAlarmApi = {
      set: (scheduledTime) => storage.setAlarm(scheduledTime),
      get: () => storage.getAlarm(),
      delete: () => storage.deleteAlarm(),
    };

    return {
      name,
      key,
      memory: this.memory,
      sql: storage.sql as unknown as SqlStorageLike,
      storage: storage as unknown as DurableObjectStorageLike,
      alarm,
      admin: fnCtx.admin as unknown as ActorAdminContext,
      env: this.env as unknown as Record<string, unknown>,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    };
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/call') {
      return Response.json(
        { ok: false, kind: 'flarebase-error', code: 404, message: 'Unknown actor operation.' },
        { status: 404 },
      );
    }

    const command = await request.json<ActorCallRequest>().catch(() => null);
    if (
      !command
      || typeof command.name !== 'string'
      || command.name.length === 0
      || typeof command.key !== 'string'
      || command.key.length === 0
      || typeof command.method !== 'string'
      || command.method.length === 0
    ) {
      return Response.json(
        { ok: false, kind: 'flarebase-error', code: 400, message: 'Invalid actor call payload.' },
        { status: 400 },
      );
    }

    const callDepth = typeof command.callDepth === 'number' && Number.isFinite(command.callDepth)
      ? Math.max(0, Math.trunc(command.callDepth))
      : 0;
    if (callDepth > MAX_ACTOR_CALL_DEPTH) {
      const { status, body } = serializeActorError(
        new FlareBaseError(
          508,
          `Actor call depth exceeded (max ${MAX_ACTOR_CALL_DEPTH}).`,
          undefined,
          'call-depth-exceeded',
        ),
      );
      return Response.json(body, { status });
    }

    const callChain = Array.isArray(command.callChain)
      ? command.callChain.filter((entry): entry is string => typeof entry === 'string')
      : [];

    try {
      await ensureServerStartup();
      const config = parseConfig(this.env);
      const actors = config.actors;
      const definition = actors && Object.hasOwn(actors, command.name)
        ? actors[command.name]
        : undefined;

      if (!definition || typeof definition.onCall !== 'function') {
        const { status, body } = serializeActorError(
          new FlareBaseError(
            404,
            `Actor '${command.name}' is not registered in config.actors.`,
            undefined,
            'actor-not-found',
          ),
        );
        return Response.json(body, { status });
      }

      const selfTarget = actorObjectName(command.name, command.key);
      if (
        this.env.ACTORS
        && this.env.ACTORS.idFromName(selfTarget).toString() !== this.ctx.id.toString()
      ) {
        const { status, body } = serializeActorError(
          new FlareBaseError(404, 'Actor instance identity mismatch.', undefined, 'actor-not-found'),
        );
        return Response.json(body, { status });
      }

      this.persistIdentity(command.name, command.key);
      const concurrency: ActorConcurrencyMode = definition.concurrency ?? 'serial';
      if (concurrency === 'serial' && callChain.includes(selfTarget)) {
        const { status, body } = serializeActorError(
          new FlareBaseError(
            508,
            `Re-entrant call detected on serial actor '${command.name}' (key '${command.key}'). Set concurrency: 'concurrent' or avoid circular calls back into the same serial actor instance.`,
            undefined,
            'actor-reentrant-deadlock',
          ),
        );
        return Response.json(body, { status });
      }

      const nextCallChain = [...callChain, selfTarget];
      const actorCtx = this.buildContext(command.name, command.key, config, callDepth, nextCallChain);

      const value = await this.enqueue(concurrency, async () =>
        definition.onCall(actorCtx, command.method, command.payload),
      );

      return Response.json({ ok: true, value: value === undefined ? null : value });
    } catch (error) {
      const { status, body } = serializeActorError(error);
      return Response.json(body, { status });
    }
  }

  async alarm(alarmInfo?: ActorAlarmInfo): Promise<void> {
    await ensureServerStartup();
    const identity = this.loadIdentity();
    if (!identity) {
      console.warn('[FlareBase] ActorDO alarm fired before actor identity metadata was initialized.');
      return;
    }

    const config = parseConfig(this.env);
    const actors = config.actors;
    const definition = actors && Object.hasOwn(actors, identity.name)
      ? actors[identity.name]
      : undefined;

    if (!definition) {
      console.warn(`[FlareBase] ActorDO alarm skipped: actor '${identity.name}' is no longer registered in config.actors.`);
      return;
    }

    if (typeof definition.onAlarm !== 'function') {
      console.warn(`[FlareBase] ActorDO alarm skipped: actor '${identity.name}' does not define onAlarm().`);
      return;
    }

    const concurrency: ActorConcurrencyMode = definition.concurrency ?? 'serial';
    const selfTarget = actorObjectName(identity.name, identity.key);
    const actorCtx = this.buildContext(identity.name, identity.key, config, 0, [selfTarget]);
    const info: ActorAlarmInfo = {
      retryCount: alarmInfo?.retryCount ?? 0,
      isRetry: alarmInfo?.isRetry ?? false,
    };

    await this.enqueue(concurrency, async () => {
      await definition.onAlarm!(actorCtx, info);
    });
  }
}
