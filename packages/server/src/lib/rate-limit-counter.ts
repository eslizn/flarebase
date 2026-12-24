interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Per-isolate in-memory Fixed Window Counter.
 * Provides config-driven rate limiting with automatic expiry cleanup.
 *
 * Accuracy:
 * - Wrangler local development (single process): exact
 * - Cloudflare Edge (multiple isolates): approximate (each isolate has own counter)
 * - The binding adds a separate provider ceiling, not a strict global quota
 */
export class FixedWindowCounter {
  private buckets = new Map<string, Bucket>();
  private lastCleanup = Date.now();
  private static readonly CLEANUP_INTERVAL = 120_000; // 2 minutes
  private static readonly MAX_BUCKETS = 50_000;

  /**
   * Check and increment counter. Returns true if within limit.
   * @param key Unique key (e.g., 'db:1.2.3.4')
   * @param limit Max requests per window
   * @param windowSec Window size in seconds
   */
  check(key: string, limit: number, windowSec: number): boolean {
    const now = Date.now();
    this.maybeCleanup(now);

    // limit=0 means "always blocked" (ban-mode) — never allow any request
    if (limit <= 0) return false;

    const windowMs = windowSec * 1000;
    const bucket = this.buckets.get(key);

    if (!bucket || now >= bucket.resetAt) {
      if (!bucket && this.buckets.size >= FixedWindowCounter.MAX_BUCKETS) {
        this.pruneExpired(now);
        if (this.buckets.size >= FixedWindowCounter.MAX_BUCKETS) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }

    if (bucket.count >= limit) {
      return false;
    }

    bucket.count++;
    return true;
  }

  /** Get remaining seconds until reset for a key (for Retry-After header).
   * Returns 0 if key has never been seen — no active rate-limit window exists. */
  getRetryAfter(key: string): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    return Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000));
  }

  /** Clear all buckets. Called when config changes to avoid stale limits blocking requests. */
  reset(): void {
    this.buckets.clear();
  }

  private pruneExpired(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.resetAt) this.buckets.delete(key);
    }
  }

  private maybeCleanup(now: number): void {
    if (now - this.lastCleanup < FixedWindowCounter.CLEANUP_INTERVAL) return;
    this.lastCleanup = now;
    this.pruneExpired(now);
  }
}

// ─── Singleton counter (shared within isolate) ───

export const counter = new FixedWindowCounter();
