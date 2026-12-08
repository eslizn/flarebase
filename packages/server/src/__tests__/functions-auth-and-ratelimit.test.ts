import { describe, expect, it, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { defineFunction } from '@flarebase/shared';
import { functionsRoute } from '../routes/functions.js';
import {
  clearFunctionRegistry,
  registerFunction,
  rebuildCompiledRoutes,
  wrapMethodExport,
  type FunctionContext,
} from '../lib/functions.js';
import { setConfig } from '../lib/runtime-config.js';
import { counter } from '../middleware/rate-limit.js';
import { authMiddleware } from '../middleware/auth.js';
import { resolveValidatedServiceKey } from '../lib/service-key.js';
import type { Env } from '../types.js';

function createApp(mockAuth: { id: string; role: string } | null = null) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    // Allow authMiddleware to parse X-FlareBase-Service-Key, or inject mock user auth
    if (mockAuth && !c.req.header('X-FlareBase-Service-Key')) {
      c.set('auth' as never, { ...mockAuth, isAnonymous: false, meta: {} } as never);
      c.set('serviceKeyToken' as never, null as never);
      return next();
    }
    return authMiddleware(c as never, next);
  });
  app.route('/api/functions', functionsRoute as never);
  return app;
}

describe('HTTP App Functions: declarative auth, serviceKey, and per-function rateLimit', () => {
  const baseEnv = {
    SERVICE_KEY: 'root-secret-key-0123456789abcdef',
    OPS_SCOPED_KEY: 'jb_ops_scoped-secret-0123456789',
    OTHER_SCOPED_KEY: 'jb_other_scoped-secret-9876543210',
  } as unknown as Env;

  beforeEach(() => {
    clearFunctionRegistry();
    counter.reset();
    setConfig({
      serviceKeys: {
        keys: [
          {
            kid: 'root',
            tier: 'root',
            secretSource: 'dashboard',
            secretRef: 'SERVICE_KEY',
            scopes: ['*'],
          },
          {
            kid: 'ops',
            tier: 'scoped',
            secretSource: 'dashboard',
            secretRef: 'OPS_SCOPED_KEY',
            scopes: ['functions:function:ops:execute'],
          },
          {
            kid: 'other',
            tier: 'scoped',
            secretSource: 'dashboard',
            secretRef: 'OTHER_SCOPED_KEY',
            scopes: ['functions:function:reports:execute'],
          },
        ],
      },
    });
  });

  const execCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

  it('enforces auth: "user" on method-export wrapped functions', async () => {
    const getHandler = defineFunction({
      auth: 'user',
      async handler(rawCtx) {
        const ctx = rawCtx as FunctionContext;
        return { uid: ctx.auth?.id };
      },
    });
    registerFunction('profile', wrapMethodExport(getHandler, 'GET'));
    rebuildCompiledRoutes();

    const anonApp = createApp(null);
    const r401 = await anonApp.request(
      'http://localhost/api/functions/profile',
      { method: 'GET' },
      baseEnv,
      execCtx,
    );
    expect(r401.status).toBe(401);

    const userApp = createApp({ id: 'u_123', role: 'user' });
    const r200 = await userApp.request(
      'http://localhost/api/functions/profile',
      { method: 'GET' },
      baseEnv,
      execCtx,
    );
    expect(r200.status).toBe(200);
    expect(await r200.json()).toEqual({ uid: 'u_123' });
  });

  it('enforces auth: "serviceKey" with root and scoped keys and exposes ctx.serviceKey', async () => {
    const opsFn = defineFunction({
      trigger: { type: 'http', method: 'POST' },
      auth: 'serviceKey',
      async handler(rawCtx) {
        const ctx = rawCtx as FunctionContext;
        return { ok: true, key: ctx.serviceKey };
      },
    });
    registerFunction('ops', wrapMethodExport(opsFn, '*'));
    rebuildCompiledRoutes();

    const app = createApp(null);

    // Missing key -> 401
    const rMissing = await app.request(
      'http://localhost/api/functions/ops',
      { method: 'POST', body: '{}' },
      baseEnv,
      execCtx,
    );
    expect(rMissing.status).toBe(401);

    // Invalid key -> 401
    const rInvalid = await app.request(
      'http://localhost/api/functions/ops',
      {
        method: 'POST',
        headers: { 'X-FlareBase-Service-Key': 'wrong-key' },
        body: '{}',
      },
      baseEnv,
      execCtx,
    );
    expect(rInvalid.status).toBe(401);

    // Valid scoped key without ops scope -> 403
    const rForbidden = await app.request(
      'http://localhost/api/functions/ops',
      {
        method: 'POST',
        headers: { 'X-FlareBase-Service-Key': 'jb_other_scoped-secret-9876543210' },
        body: '{}',
      },
      baseEnv,
      execCtx,
    );
    expect(rForbidden.status).toBe(403);

    // Valid scoped key WITH functions:function:ops:execute -> 200
    const rScoped = await app.request(
      'http://localhost/api/functions/ops',
      {
        method: 'POST',
        headers: { 'X-FlareBase-Service-Key': 'jb_ops_scoped-secret-0123456789' },
        body: '{}',
      },
      baseEnv,
      execCtx,
    );
    expect(rScoped.status).toBe(200);
    expect(await rScoped.json()).toEqual({
      ok: true,
      key: { kid: 'ops', tier: 'scoped', scopes: ['functions:function:ops:execute'] },
    });

    // Valid root key -> 200
    const rRoot = await app.request(
      'http://localhost/api/functions/ops',
      {
        method: 'POST',
        headers: { 'X-FlareBase-Service-Key': 'root-secret-key-0123456789abcdef' },
        body: '{}',
      },
      baseEnv,
      execCtx,
    );
    expect(rRoot.status).toBe(200);
    expect(await rRoot.json()).toEqual({
      ok: true,
      key: { kid: 'root', tier: 'root', scopes: ['*'] },
    });
  });

  it('enforces per-function rateLimit and bypasses it for valid Service Keys', async () => {
    const loginFn = defineFunction({
      trigger: { type: 'http', method: 'POST' },
      rateLimit: { requests: 2, window: '60s' },
      async handler() {
        return { ok: true };
      },
    });
    registerFunction('auth/wechat', wrapMethodExport(loginFn, '*'));
    rebuildCompiledRoutes();

    const app = createApp(null);
    const req = () =>
      app.request(
        'http://localhost/api/functions/auth/wechat',
        { method: 'POST', body: '{}' },
        baseEnv,
        execCtx,
      );

    expect((await req()).status).toBe(200);
    expect((await req()).status).toBe(200);
    const r429 = await req();
    expect(r429.status).toBe(429);
    expect(r429.headers.get('Retry-After')).toBeTruthy();

    // Valid Service Key bypasses per-function rate limit
    const rBypass = await app.request(
      'http://localhost/api/functions/auth/wechat',
      {
        method: 'POST',
        headers: { 'X-FlareBase-Service-Key': 'root-secret-key-0123456789abcdef' },
        body: '{}',
      },
      baseEnv,
      execCtx,
    );
    expect(rBypass.status).toBe(200);
  });

  it('resolves root Service Keys even when scopes array is omitted', () => {
    const configWithoutRootScopes = {
      serviceKeys: {
        keys: [
          {
            kid: 'root',
            tier: 'root' as const,
            secretSource: 'dashboard' as const,
            secretRef: 'SERVICE_KEY',
          } as never,
        ],
      },
    };
    const res = resolveValidatedServiceKey(
      'root-secret-key-0123456789abcdef',
      'functions:function:ops:execute',
      configWithoutRootScopes,
      baseEnv,
    );
    expect(res).toEqual({
      status: 'valid',
      key: { kid: 'root', tier: 'root', scopes: ['*'] },
    });
    expect(
      resolveValidatedServiceKey(null, 'functions:function:ops:execute', configWithoutRootScopes, baseEnv),
    ).toEqual({ status: 'missing' });
    expect(
      resolveValidatedServiceKey('wrong', 'functions:function:ops:execute', configWithoutRootScopes, baseEnv),
    ).toEqual({ status: 'invalid' });
  });
});
