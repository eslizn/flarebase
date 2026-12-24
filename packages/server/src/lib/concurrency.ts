export const FCM_SEND_CONCURRENCY = 25;
export const KV_READ_CONCURRENCY = 16;

/** Run async work over `items` with a bounded number of concurrent workers, preserving input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/** Run async work over `items` with bounded concurrency, capturing per-item outcomes in order. */
export async function mapSettledWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  return mapWithConcurrency(items, concurrency, async (item, index) => {
    try {
      return { status: 'fulfilled' as const, value: await worker(item, index) };
    } catch (reason) {
      return { status: 'rejected' as const, reason };
    }
  });
}
