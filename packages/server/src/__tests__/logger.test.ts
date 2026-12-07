import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createLogWriterMock, writeMock } = vi.hoisted(() => {
  const writeMock = vi.fn();

  return {
    createLogWriterMock: vi.fn(() => ({
      write: writeMock,
      query: vi.fn(),
    })),
    writeMock,
  };
});

vi.mock('../lib/log-writer.js', () => ({
  createLogWriter: createLogWriterMock,
}));

describe('loggerMiddleware', () => {
  beforeEach(() => {
    vi.resetModules();
    writeMock.mockReset();
    createLogWriterMock.mockReset();
    createLogWriterMock.mockImplementation(() => ({
      write: writeMock,
      query: vi.fn(),
    }));
  });

  it('logs relative request URLs without throwing', async () => {
    const { loggerMiddleware } = await import('../middleware/logger.js');
    const header = vi.fn(() => null);
    const get = vi.fn(() => undefined);
    const ctx = {
      req: {
        url: '/relative-only?hello=1',
        method: 'GET',
        header,
        raw: {},
      },
      res: {
        status: 204,
        headers: new Headers(),
      },
      get,
      env: {},
    } as any;

    await expect(loggerMiddleware(ctx, async () => {})).resolves.toBeUndefined();

    expect(createLogWriterMock).toHaveBeenCalledWith({}, undefined);
    expect(writeMock).toHaveBeenCalledWith(expect.objectContaining({
      method: 'GET',
      path: '/relative-only',
      status: 204,
    }));
  });

  it('uses the preset region and registers the deferred log with the execution context', async () => {
    const { loggerMiddleware } = await import('../middleware/logger.js');
    const raw = new Request('https://fixture.test/api/tables', { headers: { 'cf-ray': 'trace-SJC' } });
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      req: { url: raw.url, method: 'GET', header: (name: string) => raw.headers.get(name) ?? undefined, raw },
      res: new Response(null, { status: 204 }),
      get: () => undefined,
      env: { FLAREBASE_RUNTIME_MODE: 'cloudflare' },
      executionCtx: { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } },
    } as any;
    await loggerMiddleware(ctx, async () => {});
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(writeMock).toHaveBeenCalledWith(expect.objectContaining({ region: 'SJC' }));
  });

  it('skips request logging completely when analytics.logs is off', async () => {
    const { loggerMiddleware } = await import('../middleware/logger.js');
    const tasks: Promise<unknown>[] = [];
    const next = vi.fn(async () => {});
    const ctx = {
      req: { url: 'https://fixture.test/api/health', method: 'GET', header: () => null, raw: {} },
      res: new Response(null, { status: 200 }),
      get: () => undefined,
      env: { FLAREBASE_CONFIG: JSON.stringify({ analytics: { logs: 'off' } }) },
      executionCtx: { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } },
    } as any;

    await loggerMiddleware(ctx, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(createLogWriterMock).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(0);
  });

  it('forwards explicit analytics.logs mode to createLogWriter', async () => {
    const { loggerMiddleware } = await import('../middleware/logger.js');
    const env = { FLAREBASE_CONFIG: JSON.stringify({ analytics: { logs: 'console' } }) };
    const ctx = {
      req: { url: 'https://fixture.test/api/health', method: 'GET', header: () => null, raw: {} },
      res: new Response(null, { status: 200 }),
      get: () => undefined,
      env,
    } as any;

    await loggerMiddleware(ctx, async () => {});

    expect(createLogWriterMock).toHaveBeenCalledWith(env, undefined, { mode: 'console' });
    expect(writeMock).toHaveBeenCalledTimes(1);
  });
});
