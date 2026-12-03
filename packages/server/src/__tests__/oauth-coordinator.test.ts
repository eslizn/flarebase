import { describe, expect, it, vi } from 'vitest';
import type { ActorStatePort } from '@flarebase/ports';
import { OAuthCoordinator } from '../durable-objects/oauth-coordinator.js';

function fixture() {
  const records = new Map<string, unknown>();
  const state: ActorStatePort = {
    async get<T>(key: string) { return records.get(key) as T | undefined; },
    async put(key, value) { records.set(key, value); },
    async delete(key) { records.delete(key); },
    async list<T>({ prefix }: { prefix: string }) {
      return new Map([...records].filter(([key]) => key.startsWith(prefix))) as Map<string, T>;
    },
  };
  let now = 1_000;
  let scheduled: number | null = null;
  const scheduleAt = vi.fn(async (epoch: number) => { scheduled = epoch; });
  const actor = new OAuthCoordinator(state, { next: async () => scheduled, scheduleAt }, { now: () => now });
  const request = (path: string, body: Record<string, unknown>, method = 'POST') =>
    actor.fetch(new Request('https://internal' + path, { method, body: JSON.stringify(body) }));
  return {
    actor, state, records, request, scheduleAt,
    wakeAt(epoch: number) { now = epoch; scheduled = null; return actor.alarm(); },
  };
}

describe('OAuth coordinator actor state port', () => {
  it('consumes a live state once and never reads an expired state', async () => {
    const { request, wakeAt, scheduleAt, records } = fixture();
    const path = '/internal/oauth-state';
    await request(path, { key: 'once', value: 'payload', expiresAt: 2_000 });
    await request(path, { key: 'later', value: 'expired', expiresAt: 2_500 });
    expect(scheduleAt).toHaveBeenCalledExactlyOnceWith(2_000);
    expect(await (await request(path, { key: 'once' }, 'DELETE')).json()).toEqual({ value: 'payload' });
    expect(await (await request(path, { key: 'once' }, 'DELETE')).json()).toEqual({ value: null });

    await wakeAt(2_000);
    expect(records.has('oauth:once')).toBe(false);
    expect(scheduleAt).toHaveBeenLastCalledWith(2_500);
    await wakeAt(2_501);
    expect(await (await request(path, { key: 'later' }, 'DELETE')).json()).toEqual({ value: null });
  });

  it('retains a leased ticket during cleanup without touching a different prefix', async () => {
    const { request, state, records, scheduleAt, wakeAt } = fixture();
    await request('/internal/oauth-state', { key: 'ticket', value: 'pending', expiresAt: 1_500 });
    const claim = await request('/internal/oauth-completion/claim', { key: 'ticket', claimId: 'owner', leaseMs: 1_000 });
    expect(claim.status).toBe(200);
    await state.put('other:ticket', { expiresAt: 0 });
    await wakeAt(1_500);
    expect(records.has('oauth:ticket')).toBe(true);
    // The claim keeps the ticket for a five-second completion grace period.
    expect(scheduleAt).toHaveBeenLastCalledWith(7_000);
    await wakeAt(2_001);
    expect(records.has('oauth:ticket')).toBe(true);
    await wakeAt(7_001);
    expect(records.has('oauth:ticket')).toBe(false);
    expect(records.has('other:ticket')).toBe(true);
  });
});
