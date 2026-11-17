/**
 * @flarebase/ssr — Server-side rendering helpers for FlareBase.
 *
 * Provides cookie-based token management for SSR frameworks
 * (Next.js, Nuxt, SvelteKit, Remix, etc.).
 *
 * Usage:
 * ```ts
 * import { createServerClient } from '@flarebase/ssr';
 *
 * const client = createServerClient('https://my-app.flarebase.example', {
 *   cookies: {
 *     get: (name) => cookieStore.get(name)?.value,
 *     set: (name, value, options) => cookieStore.set(name, value, options),
 *     delete: (name) => cookieStore.delete(name),
 *   },
 * });
 *
 * const user = client.getUser();
 * const posts = await client.db('shared').table('posts').getList();
 * ```
 */

// Server client
export { ServerFlareBase, type ServerUser } from './server-client.js';

// Cookie token manager (for advanced usage)
export { CookieTokenManager, type CookieTokenManagerOptions } from './cookie-token-manager.js';

// Types
export type { CookieStore, CookieOptions, ServerClientOptions, ServerAuthCookieNames } from './types.js';

// Re-export core types for convenience
export type { ITokenPair } from '@flarebase/core';
export { FlareBaseError } from '@flarebase/core';
export type { FlareBaseTableMap, FlareBaseTableRecord } from '@flarebase/core';

// ─── Factory ───

import { ServerFlareBase } from './server-client.js';
import type { ServerClientOptions } from './types.js';
import type { FlareBaseTableMap } from '@flarebase/core';

/**
 * Create a server-side FlareBase client with cookie-based token management.
 *
 * @param url - FlareBase project URL
 * @param options - Cookie store and optional settings
 *
 * @example
 * // Next.js App Router (Server Component)
 * import { cookies } from 'next/headers';
 * const cookieStore = await cookies();
 * const client = createServerClient(process.env.FLAREBASE_URL!, {
 *   cookies: {
 *     get: (name) => cookieStore.get(name)?.value,
 *     set: (name, value, options) => cookieStore.set(name, value, options),
 *     delete: (name) => cookieStore.delete(name),
 *   },
 * });
 */
export function createServerClient<Schema extends FlareBaseTableMap = FlareBaseTableMap>(
  url: string,
  options: ServerClientOptions<Schema>,
): ServerFlareBase<Schema> {
  return new ServerFlareBase(url, options);
}
