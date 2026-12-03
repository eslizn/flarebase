import type { AnalyticsLogEntry } from '@flarebase/ports';

function isDurableObjectResetError(err: unknown): boolean {
  return (
    typeof err === 'object'
    && err !== null
    && 'durableObjectReset' in err
    && (err as { durableObjectReset?: unknown }).durableObjectReset === true
  );
}

/**
 * Log writer that buffers entries and flushes to LogsDO in batches.
 * LogsDO stores logs in SQLite with 3-tier pre-aggregation:
 *   _logs_raw (24h) → _logs_hourly (90d) → _logs_daily (permanent)
 *
 * Buffering: flushes at 50 entries or after 100ms, whichever comes first.
 * Uses ExecutionContext.waitUntil() for non-blocking writes.
 *
 * Retry policy: failed batches are re-queued once (retried = true).
 * If a retried batch fails again, entries fall back to console.
 * Buffer is capped at 1000 entries to prevent memory exhaustion.
 */
export class CloudflareLogsQueue {
  private static readonly MAX_BUFFER = 1000;
  private buffer: (AnalyticsLogEntry & { _retried?: boolean })[] = [];
  private flushScheduled = false;

  constructor(
    private logsDO: { fetch: (input: Request) => Promise<Response> },
    private ctx?: { waitUntil: (promise: Promise<unknown>) => void },
  ) {}

  write(entry: AnalyticsLogEntry): void {
    if (this.buffer.length >= CloudflareLogsQueue.MAX_BUFFER) {
      // Drop oldest to prevent memory exhaustion
      this.buffer.shift();
    }
    this.buffer.push(entry);

    if (this.buffer.length >= 50) {
      // Immediate flush when buffer is full
      const promise = this.flush();
      if (this.ctx) {
        this.ctx.waitUntil(promise);
      }
    } else if (!this.flushScheduled) {
      // Schedule delayed flush for batching
      this.flushScheduled = true;
      const promise = this.scheduledFlush();
      if (this.ctx) {
        this.ctx.waitUntil(promise);
      }
    }
  }

  private async scheduledFlush(): Promise<void> {
    await new Promise(r => setTimeout(r, 100));
    this.flushScheduled = false;
    await this.flush();
  }

  private async flush(): Promise<void> {
    if (!this.buffer.length) return;
    const batch = [...this.buffer];
    this.buffer = [];

    try {
      const response = await this.logsDO.fetch(
        new Request('http://internal/internal/logs/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entries: batch }),
        }),
      );
      if (!response.ok) throw new Error(`Logs actor rejected a write (HTTP ${response.status}).`);
    } catch (err) {
      // Split batch: re-queue entries that haven't been retried yet
      const retryable = batch.filter(e => !e._retried);
      const dropped = batch.filter(e => e._retried);

      if (retryable.length) {
        for (const e of retryable) e._retried = true;
        // Re-queue at front, respecting buffer cap
        const space = CloudflareLogsQueue.MAX_BUFFER - this.buffer.length;
        this.buffer.unshift(...retryable.slice(0, space));
      }

      if (isDurableObjectResetError(err)) {
        return;
      }

      if (dropped.length) {
        console.error(`[FlareBase] Failed to write ${dropped.length} logs to LogsDO (retry exhausted):`, err);
        for (const entry of dropped) {
          console.log(`[LOG] ${entry.method} ${entry.path} ${entry.status} ${entry.duration}ms`);
        }
      } else {
        console.warn(`[FlareBase] LogsDO write failed, ${retryable.length} entries queued for retry:`, err);
      }
    }
  }

}
