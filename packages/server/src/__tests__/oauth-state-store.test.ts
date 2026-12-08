import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(protected readonly ctx: unknown) {}
  },
}));

import { AuthDO } from '../durable-objects/auth-do.js';
import { getOAuthStateCoordinator } from '../lib/worker-bindings.js';
import type { Env } from '../types.js';

class FakeDurableObjectStorage {
  readonly records = new Map<string, unknown>();
  alarm: number | null = null;

  async get<T>(key: string): Promise<T | undefined> {
    return this.records.get(key) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.records.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.records.delete(key);
  }

  async list<T>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const prefix = options?.prefix ?? '';
    return new Map(
      [...this.records.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key, value as T]),
    );
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(value: number): Promise<void> {
    this.alarm = value;
  }
}

function coordinatorFixture(): {
  env: Env;
  storage: FakeDurableObjectStorage;
  alarm: () => Promise<void>;
} {
  const storage = new FakeDurableObjectStorage();
  const instance = new AuthDO({ storage } as unknown as DurableObjectState, {} as never);
  const stub = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => instance.fetch(new Request(input, init)),
  };
  const env = {
    AUTH: {
      idFromName: (name: string) => name,
      get: () => stub,
    },
    KV: {
      get: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as Env;
  return {
    env,
    storage,
    alarm: () => instance.alarm(),
  };
}

describe('OAuth durable completion coordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('atomically consumes transient state once', async () => {
    const { env } = coordinatorFixture();
    await getOAuthStateCoordinator(env).put('state-key', 'state-value', 300);

    await expect(getOAuthStateCoordinator(env).consume('state-key')).resolves.toBe('state-value');
    await expect(getOAuthStateCoordinator(env).consume('state-key')).resolves.toBeNull();
    expect(env.KV.get).not.toHaveBeenCalled();
    expect(env.KV.delete).not.toHaveBeenCalled();
  });

  it('extends near-expiry authority through a claim, alarm, checkpoint, and cached completion', async () => {
    const { env, storage, alarm } = coordinatorFixture();
    await getOAuthStateCoordinator(env).put('completion-key', 'initial', 1);
    const claimed = await getOAuthStateCoordinator(env).claim('completion-key', 'claim-a', 30_000);
    expect(claimed).toEqual({ status: 'claimed', value: 'initial', claimId: 'claim-a' });
    await getOAuthStateCoordinator(env).checkpoint('completion-key', 'claim-a', 'checkpointed');
    await expect(getOAuthStateCoordinator(env).renew('completion-key', 'claim-a', 30_000)).resolves.toBe(true);

    vi.advanceTimersByTime(2_000);
    await alarm();
    expect(storage.records.has('oauth:completion-key')).toBe(true);

    await getOAuthStateCoordinator(env).complete('completion-key', 'claim-a', 'exact-result', 300);
    await expect(getOAuthStateCoordinator(env).claim('completion-key', 'claim-b'))
      .resolves.toEqual({ status: 'completed', value: 'exact-result' });
  });

  it('rejects a stolen old claim after its lease expires and a new claimant takes ownership', async () => {
    const { env } = coordinatorFixture();
    await getOAuthStateCoordinator(env).put('stolen-key', 'pending', 300);
    await expect(getOAuthStateCoordinator(env).claim('stolen-key', 'claim-a', 1_000))
      .resolves.toMatchObject({ status: 'claimed' });
    await expect(getOAuthStateCoordinator(env).claim('stolen-key', 'claim-b', 1_000))
      .resolves.toEqual({ status: 'in-progress' });

    vi.advanceTimersByTime(1_001);
    await expect(getOAuthStateCoordinator(env).claim('stolen-key', 'claim-b', 1_000))
      .resolves.toMatchObject({ status: 'claimed', claimId: 'claim-b' });
    await expect(getOAuthStateCoordinator(env).renew('stolen-key', 'claim-a', 1_000)).resolves.toBe(false);
    await expect(getOAuthStateCoordinator(env).complete('stolen-key', 'claim-a', 'stale', 300))
      .rejects.toThrow(/409/);

    await getOAuthStateCoordinator(env).release('stolen-key', 'claim-a');
    await getOAuthStateCoordinator(env).complete('stolen-key', 'claim-b', 'winner', 300);
    await expect(getOAuthStateCoordinator(env).claim('stolen-key', 'claim-c'))
      .resolves.toEqual({ status: 'completed', value: 'winner' });
  });

  it('throws a 503 error when the optional AUTH Durable Object binding is not configured', () => {
    expect(() => getOAuthStateCoordinator({ AUTH: undefined })).toThrow(/AUTH Durable Object/);
  });
});
