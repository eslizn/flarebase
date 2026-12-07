import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  cleanExpiredSessionsMock,
  cleanStaleAnonymousAccountsMock,
  ensureAuthSchemaMock,
  deleteAnonMock,
  resolveAuthDbMock,
  scheduledClaimManyMock,
  scheduledSettleManyMock,
  scheduledPruneMock,
} = vi.hoisted(() => ({
  cleanExpiredSessionsMock: vi.fn(),
  cleanStaleAnonymousAccountsMock: vi.fn(),
  ensureAuthSchemaMock: vi.fn(),
  deleteAnonMock: vi.fn(),
  resolveAuthDbMock: vi.fn(),
  scheduledClaimManyMock: vi.fn(),
  scheduledSettleManyMock: vi.fn(),
  scheduledPruneMock: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

vi.mock('../lib/auth-db.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth-db.js')>('../lib/auth-db.js');
  return {
    ...actual,
    resolveAuthDb: resolveAuthDbMock,
  };
});

vi.mock('../lib/cloudflare/scheduler.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/cloudflare/scheduler.js')>(
    '../lib/cloudflare/scheduler.js',
  );
  return {
    ...actual,
    cloudflareScheduleStore: () => ({
      claimMany: scheduledClaimManyMock,
      settleMany: scheduledSettleManyMock,
      prune: scheduledPruneMock,
    }),
  };
});

describe('scheduled handler', () => {
  it('rejects invalid Worker event times before claiming a delivery', async () => {
    const { executeManagedScheduledEvent } = await import('../lib/managed-scheduled-runtime.js');
    await expect(executeManagedScheduledEvent({ cron: '0 * * * *', scheduledTime: 8.65e15 } as ScheduledEvent, {} as never, {} as never))
      .rejects.toThrow(/valid.*epoch/);
    expect(scheduledClaimManyMock).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as Record<string, unknown>).__FLAREBASE_RUNTIME_CONFIG__;
    cleanExpiredSessionsMock.mockReset().mockResolvedValue(undefined);
    cleanStaleAnonymousAccountsMock.mockReset().mockResolvedValue([]);
    ensureAuthSchemaMock.mockReset().mockResolvedValue(undefined);
    deleteAnonMock.mockReset().mockResolvedValue(undefined);
    resolveAuthDbMock.mockReset().mockReturnValue({
      ensureAuthSchema: ensureAuthSchemaMock, cleanExpiredSessions: cleanExpiredSessionsMock,
      cleanStaleAnonymousAccounts: cleanStaleAnonymousAccountsMock, deleteAnon: deleteAnonMock,
    });
    scheduledClaimManyMock.mockReset().mockImplementation(async (requests) => requests.map((request: {
      cron: string;
      scheduledTime: number;
      itemId: string;
      lane: 'app-function' | 'plugin-function' | 'extra-cron' | 'system';
      now: number;
      leaseExpiresAt: number;
    }) => ({
      request,
      claimed: true,
      reason: 'new',
      state: {
        cron: request.cron,
        scheduledTime: request.scheduledTime,
        itemId: request.itemId,
        lane: request.lane,
        status: 'running',
        attempt: 1,
        startedAt: request.now,
        leaseExpiresAt: request.leaseExpiresAt,
        settledAt: null,
        lastError: null,
      },
    })));
    scheduledSettleManyMock.mockReset().mockResolvedValue(undefined);
    scheduledPruneMock.mockReset().mockResolvedValue(undefined);
  });

  it('runs system cleanup even when no user schedule functions are registered', async () => {
    const worker = (await import('../index.js')).default;
    const { setConfig } = await import('../lib/runtime-config.js');
    setConfig({ auth: { anonymousAuth: true } });
    const storage = {
      list: vi.fn().mockResolvedValue({ objects: [], truncated: false }),
      delete: vi.fn(),
    };
    const ctx = {
      waitUntil: vi.fn(),
    };

    await worker.scheduled(
      {
        cron: '0 3 * * *',
        scheduledTime: Date.parse('2026-03-07T03:00:00Z'),
      } as never,
      { STORAGE: storage } as never,
      ctx as never,
    );

    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(scheduledPruneMock).toHaveBeenCalledTimes(1);
    expect(resolveAuthDbMock).toHaveBeenCalledTimes(1);
    expect(ensureAuthSchemaMock).toHaveBeenCalledExactlyOnceWith();
    expect(cleanExpiredSessionsMock).toHaveBeenCalledExactlyOnceWith();
    expect(cleanStaleAnonymousAccountsMock).toHaveBeenCalledWith(30);
    expect(deleteAnonMock).not.toHaveBeenCalled();
    expect(storage.list).toHaveBeenCalledWith({
      prefix: '__flarebase_internal__/signed-upload-grants/',
      limit: 1000,
    });
    expect(storage.delete).not.toHaveBeenCalled();
  }, 15_000);

  it('runs system maintenance with a versioned plugin and no control database', async () => {
    const worker = (await import('../index.js')).default;
    const { setConfig } = await import('../lib/runtime-config.js');
    setConfig({
      release: true,
      plugins: [{ name: 'cert-plugin', version: '0.1.0', pluginApiVersion: 1, config: {} }],
    });

    await worker.scheduled(
      { cron: '0 3 * * *', scheduledTime: Date.parse('2026-03-07T03:00:00Z') } as never,
      {} as never,
      { waitUntil: vi.fn() } as never,
    );

    expect(scheduledPruneMock).toHaveBeenCalledTimes(1);
    expect(cleanExpiredSessionsMock).toHaveBeenCalledExactlyOnceWith();
    expect(scheduledSettleManyMock).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('routes an overlapping minute only to the function owned by event.cron', async () => {
    const worker = (await import('../index.js')).default;
    const { registerFunction } = await import('../lib/functions.js');
    const hourlyHandler = vi.fn().mockResolvedValue(undefined);
    const dailyHandler = vi.fn().mockResolvedValue(undefined);
    registerFunction('hourly', {
      trigger: { type: 'schedule', cron: '0 * * * *' },
      handler: hourlyHandler,
    });
    registerFunction('daily', {
      trigger: { type: 'schedule', cron: '0 3 * * *' },
      handler: dailyHandler,
    });

    const ctx = {
      waitUntil: vi.fn(),
    };

    await worker.scheduled(
      {
        cron: '0 * * * *',
        scheduledTime: Date.parse('2026-03-07T03:00:00Z'),
      } as never,
      {} as never,
      ctx as never,
    );

    expect(hourlyHandler).toHaveBeenCalledTimes(1);
    expect(dailyHandler).not.toHaveBeenCalled();
    expect(hourlyHandler.mock.calls[0]?.[0]).toMatchObject({
      data: {
        after: {
          cron: '0 * * * *',
          scheduledTime: '2026-03-07T03:00:00.000Z',
          scheduleIdentity: 'app-function:hourly#default',
          attempt: 1,
        },
      },
    });
    expect(
      (hourlyHandler.mock.calls[0]?.[0] as { data: { after: { deliveryId: string } } })
        .data.after.deliveryId,
    ).toContain('app-function:hourly#default');
    expect(resolveAuthDbMock).not.toHaveBeenCalled();
    expect(scheduledClaimManyMock.mock.calls[0]?.[0]).toMatchObject([
      { itemId: 'app-function:hourly#default', cron: '0 * * * *' },
    ]);
  }, 15_000);

  it('routes plugin, extra-cron, and system identities without cross-lane amplification', async () => {
    const worker = (await import('../index.js')).default;
    const { registerFunction } = await import('../lib/functions.js');
    const { setConfig } = await import('../lib/runtime-config.js');
    const pluginHandler = vi.fn().mockResolvedValue(undefined);
    const appHandler = vi.fn().mockResolvedValue(undefined);
    const plugin = {
      name: 'audit-plugin',
      version: '0.1.0',
      pluginApiVersion: 1,
      config: {},
      functions: {
        rotate: {
          trigger: { type: 'schedule' as const, cron: '15 * * * *' },
          handler: pluginHandler,
        },
      },
    };
    setConfig({
      release: true,
      plugins: [plugin],
      cloudflare: { extraCrons: ['30 * * * *'] },
    });
    registerFunction('ordinary', {
      trigger: { type: 'schedule', cron: '45 * * * *' },
      handler: appHandler,
    });
    const ctx = { waitUntil: vi.fn() };
    const env = {};

    await worker.scheduled(
      { cron: '15 * * * *', scheduledTime: Date.parse('2026-03-07T03:15:00Z') } as never,
      env as never,
      ctx as never,
    );
    expect(pluginHandler).toHaveBeenCalledTimes(1);
    expect(appHandler).not.toHaveBeenCalled();
    expect(resolveAuthDbMock).not.toHaveBeenCalled();
    expect(scheduledClaimManyMock.mock.calls[0]?.[0]).toMatchObject([
      { itemId: 'plugin-function:audit-plugin/rotate', lane: 'plugin-function' },
    ]);

    scheduledClaimManyMock.mockClear();
    await worker.scheduled(
      { cron: '30 * * * *', scheduledTime: Date.parse('2026-03-07T03:30:00Z') } as never,
      env as never,
      ctx as never,
    );
    expect(pluginHandler).toHaveBeenCalledTimes(1);
    expect(appHandler).not.toHaveBeenCalled();
    expect(resolveAuthDbMock).not.toHaveBeenCalled();
    expect(scheduledClaimManyMock.mock.calls[0]?.[0]).toMatchObject([
      { itemId: 'extra-cron:30 * * * *', lane: 'extra-cron' },
    ]);
  }, 15_000);

  it('rejects provider completion when App Function waitUntil work fails', async () => {
    const worker = (await import('../index.js')).default;
    const { registerFunction } = await import('../lib/functions.js');
    registerFunction('late-failure', {
      trigger: { type: 'schedule', cron: '* * * * *' },
      handler: vi.fn(async (functionContext: unknown) => {
        const context = functionContext as { waitUntil(promise: Promise<unknown>): void };
        context.waitUntil(Promise.reject(new Error('late synthetic failure')));
      }),
    });

    await expect(worker.scheduled(
      { cron: '* * * * *', scheduledTime: Date.parse('2026-03-07T03:31:00Z') } as never,
      {} as never,
      { waitUntil: vi.fn() } as never,
    )).rejects.toThrow("app-function:late-failure#default=failed");

    expect(scheduledSettleManyMock.mock.calls[0]?.[0]).toMatchObject([
      {
        itemId: 'app-function:late-failure#default',
        status: 'failed',
        attempt: 1,
      },
    ]);
  }, 15_000);

  it('fails closed when a stale provider cron has no managed owner', async () => {
    const worker = (await import('../index.js')).default;
    await expect(worker.scheduled(
      { cron: '5 * * * *', scheduledTime: Date.parse('2026-03-07T03:05:00Z') } as never,
      {} as never,
      { waitUntil: vi.fn() } as never,
    )).rejects.toThrow("No managed schedule owns triggering cron '5 * * * *'");
    expect(scheduledClaimManyMock).not.toHaveBeenCalled();
    expect(scheduledSettleManyMock).not.toHaveBeenCalled();
  }, 15_000);
});
