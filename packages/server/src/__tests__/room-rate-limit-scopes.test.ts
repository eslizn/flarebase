import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

describe('room rate-limit scopes', () => {
  it('keeps signal/admin buckets independent per connection', async () => {
    const { RoomRuntimeBase } = await import('../durable-objects/room-runtime-base.js');
    const { RoomRateLimiter } = await import('../durable-objects/room/rate-limiter.js');

    const room: any = Object.create(RoomRuntimeBase.prototype);
    room.config = { room: {
      rateLimit: {
        actions: 2,
        signals: 4,
        admin: 1,
      },
    } };
    room.rateLimiter = new RoomRateLimiter();

    expect(room.checkRateLimit('conn-1', 'signals')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'signals')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'signals')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'signals')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'signals')).toBe(false);

    expect(room.checkRateLimit('conn-1', 'admin')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'admin')).toBe(false);

    expect(room.checkRateLimit('conn-1', 'actions')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'actions')).toBe(true);
    expect(room.checkRateLimit('conn-1', 'actions')).toBe(false);
  });
});
