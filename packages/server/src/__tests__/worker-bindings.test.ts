import { afterEach, expect, it, vi } from 'vitest';
import { getAnalytics, getEmailSender, getPushSender, getRateLimitCeiling, getRequestBackground, getVectorIndex, requireRequestBackground } from '../lib/worker-bindings.js';
import { setConfig } from '../lib/runtime-config.js';
import { buildFunctionVectorizeProxy } from '../lib/functions.js';
import { vectorizeRoute } from '../routes/vectorize.js';
import type { Env } from '../types.js';
import type { FlareBaseConfig } from '@flarebase/shared';

afterEach(() => {
  setConfig({});
  vi.unstubAllGlobals();
});

it('only selects rate ceilings by known groups and retains the identity', async () => {
  const limit = vi.fn().mockResolvedValue({ success: false });
  const auth = { limit };
  const env = { AUTH_RATE_LIMITER: auth, AUTH_SIGNUP_RATE_LIMITER: { limit: async () => ({ success: true }) } } as unknown as Env;
  await expect(getRateLimitCeiling(env, 'auth')!.limit({ key: 'ip:fixture' })).resolves.toEqual({ success: false });
  expect(limit).toHaveBeenCalledWith({ key: 'ip:fixture' });
  await expect(getRateLimitCeiling(env, 'authSignup')!.limit({ key: 'ip:fixture' })).resolves.toEqual({ success: true });
  expect(getRateLimitCeiling(env, 'authSignin')).toBeUndefined();
  expect(getRateLimitCeiling(env, '__proto__')).toBeUndefined();
});

it('uses the Workers execution context when present', async () => {
  const task = Promise.resolve('done');
  const waitUntil = vi.fn();
  const context = { env: { FLAREBASE_RUNTIME_MODE: 'cloudflare' }, executionCtx: { waitUntil } };
  getRequestBackground(context)!.waitUntil(task);
  expect(waitUntil).toHaveBeenCalledExactlyOnceWith(task);
  expect(getRequestBackground({ get executionCtx(): never { throw new Error('missing Hono execution context'); } }))
    .toBeUndefined();
  expect(requireRequestBackground(context)).toHaveProperty('waitUntil');
  expect(() => requireRequestBackground({})).toThrow('no runtime background context');
});

it('records with the bound analytics dataset without inventing query capabilities', () => {
  expect(getAnalytics({})).toBeUndefined();
  const writeDataPoint = vi.fn();
  const port = getAnalytics({ ANALYTICS: { writeDataPoint } });
  expect(port?.metrics).toBeUndefined();
  expect(port?.events).toBeUndefined();
  port?.recordLog({ method: 'GET', path: '/records', status: 200, duration: 10 });
  expect(writeDataPoint).toHaveBeenCalledOnce();
  expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
    blobs: expect.arrayContaining(['/records', 'GET']),
    doubles: expect.arrayContaining([200, 10]),
  }));
});

it('binds email delivery without exposing its Worker transport to callers', async () => {
  const send = vi.fn().mockResolvedValue({ messageId: 'bound-delivery' });
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  const env = { CUSTOM_MAIL: { send } } as unknown as Env;
  expect(getEmailSender(undefined, env)).toBeNull();
  const mail = getEmailSender({ provider: 'cloudflare', from: 'sender@example.test', binding: 'CUSTOM_MAIL' }, env)!;
  expect(mail.supportsIdempotency).toBe(false);
  await expect(mail.send({
    to: 'recipient@example.test', subject: 'Test', html: '<p>Test</p>', idempotencyKey: 'delivery',
  })).resolves.toEqual({ success: true, messageId: 'bound-delivery' });
  expect(send).toHaveBeenCalledWith({
    from: 'sender@example.test', to: 'recipient@example.test', subject: 'Test', html: '<p>Test</p>',
  });
  expect(network).not.toHaveBeenCalled();
});

it('selects the configured push transport without reading or modifying device storage', async () => {
  const env = { MOCK_FCM_BASE_URL: 'https://mock.example', PUSH_FCM_SERVICE_ACCOUNT: 'fixture' } as unknown as Env;
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', send);
  expect(getPushSender(undefined, env)).toBeNull();
  const push = getPushSender({ fcm: { projectId: 'fixture' } }, env);
  expect(push).not.toBeNull();
  await expect(push?.broadcast({ title: 'Test' })).resolves.toEqual({ success: true });
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith('https://mock.example/v1/projects/fixture/messages:send',
    expect.objectContaining({ body: expect.stringContaining('"topic":"all"') }));
});

const config: FlareBaseConfig = {
  vectorize: { documents: { dimensions: 2, metric: 'cosine', binding: 'DOCUMENTS' } },
  serviceKeys: {
    keys: [{ kid: 'root', tier: 'root', scopes: ['*'], secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }],
  },
};

function vectorFixture() {
  const binding = {
    async insert() { return { mutationId: 'insert' }; },
    async upsert() { return { mutationId: 'upsert' }; },
    async deleteByIds() { return { mutationId: 'delete' }; },
    async getByIds() { return []; },
    async describe() { return { vectorCount: 1 }; },
    async query() { return { matches: [], count: 0 }; },
    async queryById(this: unknown, id: string) {
      expect(this).toBe(binding);
      return { matches: [{ id, score: 1, values: Float32Array.of(6, 7) }], count: 1 };
    },
  };
  const env = { DOCUMENTS: binding, SERVICE_KEY: 'fixture-root-key' } as unknown as Env;
  return { binding, env };
}

it('uses the same bound vector operations from the HTTP API and the trusted function proxy', async () => {
  const { env } = vectorFixture();
  setConfig(config);
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  const proxy = buildFunctionVectorizeProxy('documents', config, env);
  const rows = [{ id: 'searched', score: 1, values: [6, 7] }];
  const request = (payload: unknown, bindings = env) => vectorizeRoute.request('/documents', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-FlareBase-Service-Key': 'fixture-root-key' },
    body: JSON.stringify(payload),
  }, bindings);
  await expect(proxy.queryById('searched')).resolves.toEqual(rows);
  await expect(proxy.upsert([{ id: 'stored', values: [6, 7] }])).resolves.toEqual({
    ok: true, count: 1, mutationId: 'upsert',
  });
  const response = await request({ action: 'queryById', vectorId: 'searched', returnValues: true });
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ matches: rows, count: 1 });
  const description = { vectorCount: 1, dimensions: 2, metric: 'cosine' };
  await expect(proxy.describe()).resolves.toMatchObject(description);
  await expect((await request({ action: 'describe' })).json()).resolves.toMatchObject(description);
  expect(getVectorIndex(env, 'documents', config.vectorize!.documents)?.capabilities.queryById).toBe(true);
  expect(network).not.toHaveBeenCalled();
});
