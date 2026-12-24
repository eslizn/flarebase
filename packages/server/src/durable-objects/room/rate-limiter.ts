import {
  DEFAULT_RATE_LIMIT_ACTIONS,
  type RoomRateLimitScope,
} from './protocol.js';

export interface RateBucket {
  tokens: number;
  lastRefill: number;
}

export interface RoomRateLimitConfig {
  actions: number;
  signals?: number;
  admin?: number;
}

/** Per-connection, per-scope token-bucket rate limiter for Room actors. */
export class RoomRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  check(
    connectionId: string,
    scope: RoomRateLimitScope = 'actions',
    rateLimit?: RoomRateLimitConfig,
    now: number = Date.now(),
  ): boolean {
    const maxActions = (
      scope === 'signals'
        ? rateLimit?.signals
        : scope === 'admin'
          ? rateLimit?.admin
          : undefined
    ) ?? rateLimit?.actions ?? DEFAULT_RATE_LIMIT_ACTIONS;

    const bucketKey = `${connectionId}:${scope}`;
    let bucket = this.buckets.get(bucketKey);

    if (!bucket) {
      bucket = { tokens: maxActions, lastRefill: now };
      this.buckets.set(bucketKey, bucket);
    }

    // Refill tokens (1 token per 1000/maxActions ms)
    const elapsed = now - bucket.lastRefill;
    const refill = (elapsed / 1000) * maxActions;
    bucket.tokens = Math.min(maxActions, bucket.tokens + refill);
    bucket.lastRefill = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Drop all buckets for a closed connection to avoid unbounded map growth. */
  clear(connectionId: string): void {
    const prefix = `${connectionId}:`;
    for (const key of this.buckets.keys()) {
      if (key.startsWith(prefix)) {
        this.buckets.delete(key);
      }
    }
  }
}
