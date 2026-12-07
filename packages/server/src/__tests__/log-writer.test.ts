import { describe, expect, it, vi } from 'vitest';
import { CloudflareLogsQueue } from '../lib/cloudflare/analytics-log-queue.js';
import type { AnalyticsLogEntry } from '../lib/cloudflare/analytics-data.js';

function makeEntry(index: number): AnalyticsLogEntry {
  return {
    method: 'GET',
    path: `/logs/${index}`,
    status: 200,
    duration: 1,
    timestamp: Date.now(),
  };
}

describe('CloudflareLogsQueue', () => {
  it('requeues durable object reset failures without noisy warnings', async () => {
    const firstError = Object.assign(new Error('reset'), { durableObjectReset: true });
    const fetchMock = vi
      .fn(async (_input: RequestInfo) => new Response(null, { status: 200 }))
      .mockRejectedValueOnce(firstError);
    const pending: Promise<unknown>[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writer = new CloudflareLogsQueue(
      { fetch: fetchMock },
      { waitUntil(promise) { pending.push(promise); } },
    );

    for (let index = 0; index < 50; index++) {
      writer.write(makeEntry(index));
    }
    await Promise.all(pending.splice(0));

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    writer.write(makeEntry(50));
    await Promise.all(pending.splice(0));

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe('createLogWriter modes and optional STORAGE', () => {
  it('supports off, console, do, and auto modes', async () => {
    const { createLogWriter } = await import('../lib/log-writer.js');
    const writeDataPoint = vi.fn();
    const doFetch = vi.fn(async () => new Response(null, { status: 200 }));
    const env = {
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
      LOGS: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: doFetch }) as unknown as DurableObjectStub),
      } as unknown as DurableObjectNamespace,
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      createLogWriter(env, undefined, { mode: 'off' }).write(makeEntry(1));
      expect(writeDataPoint).not.toHaveBeenCalled();
      expect(doFetch).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();

      createLogWriter(env, undefined, { mode: 'console' }).write(makeEntry(2));
      expect(writeDataPoint).not.toHaveBeenCalled();
      expect(doFetch).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledTimes(1);

      // 'do' bypasses ANALYTICS dataset and uses LOGS DO queue instead
      const pending: Promise<unknown>[] = [];
      const doWriter = createLogWriter(
        env,
        { waitUntil(promise) { pending.push(promise); } },
        { mode: 'do' },
      );
      for (let i = 0; i < 50; i++) {
        doWriter.write(makeEntry(i));
      }
      await Promise.all(pending);
      expect(writeDataPoint).not.toHaveBeenCalled();
      expect(doFetch).toHaveBeenCalled();

      // 'auto' prefers ANALYTICS dataset when bound
      createLogWriter(env).write(makeEntry(3));
      expect(writeDataPoint).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('throws 503 FlareBaseError when STORAGE binding is missing', async () => {
    const { getObjectStorage } = await import('../lib/worker-storage.js');
    expect(() => getObjectStorage({})).toThrow(/Storage binding is not configured/);
    try {
      getObjectStorage({});
    } catch (err) {
      expect((err as { code?: number; slug?: string }).code).toBe(503);
      expect((err as { code?: number; slug?: string }).slug).toBe('storage-not-configured');
    }
  });
});
