import {
  FlareBaseError,
  FunctionError,
  type FlareBaseConfig,
  type FunctionActorProxy,
  type FunctionActorStub,
  type FunctionErrorCodeType,
} from '@flarebase/shared';
import type { Env } from '../types.js';
import { parseConfig } from './runtime-config.js';

/** Safety fuse against accidental infinite Function <-> Actor recursion. */
export const MAX_ACTOR_CALL_DEPTH = 16;

/** Compute a collision-free Durable Object name for a registered (name, key) actor instance. */
export function actorObjectName(name: string, key: string): string {
  return `flarebase:actor:${name}\u0000${key}`;
}

export interface ActorCallRequest {
  name: string;
  key: string;
  method: string;
  payload?: unknown;
  callDepth: number;
  callChain?: string[];
}

export type ActorCallErrorPayload =
  | {
      ok: false;
      kind: 'function-error';
      code: string;
      message: string;
      status: number;
      details?: Record<string, unknown>;
    }
  | {
      ok: false;
      kind: 'flarebase-error';
      code: number;
      message: string;
      data?: Record<string, { code: string; message: string }>;
      slug?: string;
    }
  | {
      ok: false;
      kind: 'error';
      name: string;
      message: string;
    };

export type ActorCallResponse =
  | { ok: true; value: unknown }
  | ActorCallErrorPayload;

export function serializeActorError(error: unknown): {
  status: number;
  body: ActorCallErrorPayload;
} {
  if (error instanceof FunctionError) {
    return {
      status: error.httpStatus,
      body: {
        ok: false,
        kind: 'function-error',
        code: error.code,
        message: error.message,
        status: error.httpStatus,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }

  if (error instanceof FlareBaseError) {
    return {
      status: error.code,
      body: {
        ok: false,
        kind: 'flarebase-error',
        code: error.code,
        message: error.message,
        ...(error.data !== undefined ? { data: error.data } : {}),
        ...(error.slug !== undefined ? { slug: error.slug } : {}),
      },
    };
  }

  if (error instanceof Error) {
    return {
      status: 500,
      body: {
        ok: false,
        kind: 'error',
        name: error.name || 'Error',
        message: error.message || 'Actor execution failed.',
      },
    };
  }

  return {
    status: 500,
    body: {
      ok: false,
      kind: 'error',
      name: 'Error',
      message: typeof error === 'string' && error.length > 0 ? error : 'Actor execution failed.',
    },
  };
}

export function deserializeActorError(status: number, body: Partial<ActorCallErrorPayload> | null): Error {
  if (body?.kind === 'function-error' && typeof body.code === 'string' && typeof body.message === 'string') {
    return new FunctionError(
      body.code as FunctionErrorCodeType,
      body.message,
      body.details,
    );
  }

  if (body?.kind === 'flarebase-error' && typeof body.message === 'string') {
    return new FlareBaseError(
      typeof body.code === 'number' ? body.code : status,
      body.message,
      body.data,
      body.slug,
    );
  }

  const message = typeof body?.message === 'string' && body.message.length > 0
    ? body.message
    : `Actor call failed (HTTP ${status}).`;
  const err = new Error(message);
  if (body?.kind === 'error' && typeof body.name === 'string' && body.name.length > 0) {
    err.name = body.name;
  }
  return err;
}

export function createActorProxy(options: {
  name: string;
  env?: Env;
  config?: FlareBaseConfig;
  callDepth?: number;
  callChain?: readonly string[];
}): FunctionActorProxy {
  const { name, env, config, callDepth = 0, callChain } = options;
  if (typeof name !== 'string' || name.trim().length === 0 || name.includes('\0')) {
    throw new FlareBaseError(400, 'Actor name must be a non-empty string without null bytes.', undefined, 'invalid-actor-name');
  }

  const resolvedConfig = config ?? (env ? parseConfig(env) : {});
  const actors = resolvedConfig.actors;
  if (!actors || !Object.hasOwn(actors, name)) {
    throw new FlareBaseError(
      404,
      `Actor '${name}' is not registered in config.actors.`,
      undefined,
      'actor-not-found',
    );
  }

  return {
    id(key: string): FunctionActorStub {
      if (typeof key !== 'string' || key.length === 0) {
        throw new FlareBaseError(400, 'Actor instance key must be a non-empty string.', undefined, 'invalid-actor-key');
      }

      return {
        async call<TResult = unknown>(method: string, payload?: unknown): Promise<TResult> {
          if (typeof method !== 'string' || method.length === 0) {
            throw new FlareBaseError(400, 'Actor method name must be a non-empty string.', undefined, 'invalid-actor-method');
          }
          if (callDepth >= MAX_ACTOR_CALL_DEPTH) {
            throw new FlareBaseError(
              508,
              `Actor call depth exceeded (max ${MAX_ACTOR_CALL_DEPTH}). Possible circular call: ${name}.${method}`,
              undefined,
              'call-depth-exceeded',
            );
          }

          const namespace = env?.ACTORS;
          if (!namespace) {
            throw new FlareBaseError(
              500,
              'Actor Durable Object binding (ACTORS) is not configured for this Worker.',
              undefined,
              'actor-not-configured',
            );
          }

          const stub = namespace.get(namespace.idFromName(actorObjectName(name, key)));
          const requestBody: ActorCallRequest = {
            name,
            key,
            method,
            ...(payload !== undefined ? { payload } : {}),
            callDepth: callDepth + 1,
            ...(callChain && callChain.length > 0 ? { callChain: [...callChain] } : {}),
          };

          const response = await stub.fetch('https://actor.internal/call', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody),
          });

          const parsed = (await response.json().catch(() => null)) as ActorCallResponse | null;
          if (response.ok && parsed && parsed.ok === true) {
            return parsed.value as TResult;
          }

          throw deserializeActorError(
            response.status,
            parsed && parsed.ok === false ? parsed : null,
          );
        },
      };
    },
  };
}
