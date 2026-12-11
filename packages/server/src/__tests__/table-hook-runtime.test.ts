import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';

const {
  ensureAuthSchemaMock,
  resolveAuthDbMock,
  getPushPortMock,
  getDevicesForUserMock,
  providerSendMock,
} = vi.hoisted(() => ({
  ensureAuthSchemaMock: vi.fn(),
  resolveAuthDbMock: vi.fn(),
  getPushPortMock: vi.fn(),
  getDevicesForUserMock: vi.fn(),
  providerSendMock: vi.fn(),
}));

vi.mock('../lib/auth-db.js', () => ({
  resolveAuthDb: resolveAuthDbMock,
}));

vi.mock('../lib/worker-bindings.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/worker-bindings.js')>(),
  getPushSender: getPushPortMock,
}));

describe('buildTableHookRuntimeServices', () => {
  beforeEach(() => {
    vi.resetModules();
    ensureAuthSchemaMock.mockReset().mockResolvedValue(undefined);
    resolveAuthDbMock.mockReset().mockReturnValue({ ensureAuthSchema: ensureAuthSchemaMock, getDevicesForUser: getDevicesForUserMock });
    getPushPortMock.mockReset().mockReturnValue({ send: providerSendMock });
    getDevicesForUserMock.mockReset().mockResolvedValue([]);
    providerSendMock.mockReset().mockResolvedValue({ success: true });
  });

  it('publishes only custom-channel broadcasts from flat table hooks', async () => {
    const { buildTableHookRuntimeServices } = await import('../lib/table-hook-runtime.js');
    const fetch = vi.fn(async (_url: string, _options: { body: string }) => new Response(null, { status: 200 }));
    const env = { DATABASE_LIVE: { idFromName: vi.fn(), get: () => ({ fetch }) } } as unknown as Env;
    const service = buildTableHookRuntimeServices({}, env).databaseLive;
    await expect(service.broadcast('posts', 'create', {})).rejects.toThrow('custom Live channel');
    await expect(service.broadcast('dblive:posts', 'create', {})).rejects.toThrow('custom Live channel');
    expect(fetch).not.toHaveBeenCalled();
    await service.broadcast('dblive:$broadcast:news', 'create', { id: '1' });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      topic: 'dblive:$broadcast:news', message: { type: 'broadcast', event: 'create', payload: { id: '1' } },
    });
  });

  it('sends push notifications using the primary D1 without requiring KV', async () => {
    const { buildTableHookRuntimeServices } = await import('../lib/table-hook-runtime.js');
    const authDb = { ensureAuthSchema: ensureAuthSchemaMock, getDevicesForUser: getDevicesForUserMock };
    resolveAuthDbMock.mockReturnValue(authDb);
    getDevicesForUserMock.mockResolvedValue([
      { token: 'token-1', platform: 'ios' },
      { token: 'token-2', platform: 'android' },
    ]);
    const env = {
      DB: {} as D1Database,
    } as Env;

    const pushConfig = {
      fcm: {
        projectId: 'demo-project',
        serviceAccount: '{"client_email":"demo@example.com"}',
      },
    };
    const services = buildTableHookRuntimeServices({ push: pushConfig } as never, env);
    await services.push.send('user-123', { title: 'Hello', body: 'World' });

    expect(resolveAuthDbMock).toHaveBeenCalledWith(env);
    expect(ensureAuthSchemaMock).toHaveBeenCalledWith();
    expect(getPushPortMock).toHaveBeenCalledWith(pushConfig, env);
    expect(getDevicesForUserMock).toHaveBeenCalledWith( 'user-123');
    expect(providerSendMock).toHaveBeenCalledTimes(2);
    expect(providerSendMock).toHaveBeenNthCalledWith(1, {
      token: 'token-1',
      platform: 'ios',
      payload: { title: 'Hello', body: 'World' },
    });
    expect(providerSendMock).toHaveBeenNthCalledWith(2, {
      token: 'token-2',
      platform: 'android',
      payload: { title: 'Hello', body: 'World' },
    });
  });

  it('summarizes rejected and unsuccessful deliveries without logging device or payload data', async () => {
    const { buildTableHookRuntimeServices } = await import('../lib/table-hook-runtime.js');
    getDevicesForUserMock.mockResolvedValue(['one', 'two', 'three'].map(token => ({ token, platform: 'ios' })));
    providerSendMock.mockRejectedValueOnce(new Error('delivery failed')).mockResolvedValueOnce({ success: false });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await buildTableHookRuntimeServices({}, {} as Env).push.send('example', { body: 'sample' });
      expect(providerSendMock).toHaveBeenCalledTimes(3);
      expect(warning.mock.calls).toEqual([
        ['[FlareBase] Table hook push delivery incomplete', { failed: 2, total: 3 }],
      ]);
    } finally {
      warning.mockRestore();
    }
  });

  it('does not fall back to KV when primary D1 resolution fails', async () => {
    const { buildTableHookRuntimeServices } = await import('../lib/table-hook-runtime.js');
    resolveAuthDbMock.mockImplementation(() => {
      throw new Error('missing auth db');
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = {
      KV: {} as KVNamespace,
    } as Env;

    const pushConfig = {
      fcm: {
        projectId: 'demo-project',
        serviceAccount: '{"client_email":"demo@example.com"}',
      },
    };
    const services = buildTableHookRuntimeServices({ push: pushConfig } as never, env);
    try {
      await services.push.send('user-123', { body: 'No fallback' });
      expect(ensureAuthSchemaMock).not.toHaveBeenCalled();
      expect(getDevicesForUserMock).not.toHaveBeenCalled();
      expect(providerSendMock).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith('[FlareBase] table hook push.send failed:', expect.any(Error));
    } finally {
      warning.mockRestore();
    }
  });
});
