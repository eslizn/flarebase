import type { WorkerKv } from './binding-types.js';

export interface CloudflareKvBinding {
  get(key: string): Promise<string | null>;
  get(key: string, type: 'json'): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
  } & ({ list_complete: true } | { list_complete: false; cursor: string })>;
}

export function cloudflareKv(binding: CloudflareKvBinding): WorkerKv {
  return {
    get: key => binding.get(key),
    getJson: key => binding.get(key, 'json'),
    put: (key, value, options) => binding.put(key, value, options?.ttlSeconds === undefined
      ? undefined
      : { expirationTtl: options.ttlSeconds }),
    delete: key => binding.delete(key),
    async list({ prefix, limit, cursor }) {
      const page = await binding.list({ prefix, cursor, ...(limit === undefined ? {} : { limit }) });
      const keys = page.keys.map(key => key.name);
      if (page.list_complete) return { keys };
      if (!page.cursor || page.cursor === cursor) throw new Error('KV listing did not advance its cursor.');
      return { keys, cursor: page.cursor };
    },
  };
}

/** Resolve a runtime binding without returning the native KV namespace. */
export function cloudflareNamedKv(bindings: object | undefined, name: string): WorkerKv | undefined {
  if (!bindings || !Object.hasOwn(bindings, name)) return undefined;
  const candidate = (bindings as Record<string, unknown>)[name];
  if (!candidate || typeof candidate !== 'object') return undefined;
  const native = candidate as Partial<CloudflareKvBinding>;
  if (typeof native.get !== 'function' || typeof native.put !== 'function'
    || typeof native.delete !== 'function' || typeof native.list !== 'function') return undefined;
  return cloudflareKv(native as CloudflareKvBinding);
}
