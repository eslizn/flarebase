/** Non-durable publish/subscribe transport. Consumers may deduplicate a retried delivery ID. */
export interface LivePublisher {
  publish(publication: { topic: string; deliveryId: string; message: unknown }): Promise<void>;
}

/** Text KV with provider-owned cursors and optional expiry in seconds. */
export interface WorkerKv {
  get(key: string): Promise<string | null>;
  getJson(key: string): Promise<unknown>;
  put(key: string, value: string, options?: { ttlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }>;
}
