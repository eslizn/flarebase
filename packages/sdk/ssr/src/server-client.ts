/**
 * ServerFlareBase — SSR-optimized FlareBase client.
 *
 * Uses cookie-based token management instead of localStorage.
 * Provides table(), storage, and functions access on behalf of the authenticated user.
 *
 * Usage:
 * ```ts
 * import { createServerClient } from '@eslizn/flarebase/ssr';
 * const client = createServerClient('https://my-app.flarebase.example', {
 *   cookies: cookieStore,
 * });
 * const posts = await client.table('posts').getList();
 * const health = await client.functions.get('public/health');
 * ```
 */

import {
  HttpClient,
  TableRef,
  StorageClient,
  FunctionsClient,
  DefaultDbApi,
  HttpClientAdapter,
} from '@flarebase/core';
import type { ITokenPair } from '@flarebase/core';
import type { FlareBaseTableMap } from '@flarebase/core';
import { CookieTokenManager } from './cookie-token-manager.js';
import type { ServerClientOptions } from './types.js';

/** Decoded user from JWT access token (payload only, no verification). */
export interface ServerUser {
  id: string;
  email?: string;
  displayName?: string;
  avatarUrl?: string;
  role?: string;
  isAnonymous?: boolean;
  emailVisibility?: string;
  custom?: Record<string, unknown>;
}

/**
 * Server-side FlareBase client for SSR environments.
 *
 * Exposes: table(), storage, functions, getUser(), getSession().
 * Does NOT expose: auth signIn/signUp (client-side only), database-live, room, push.
 */
export class ServerFlareBase<Schema extends FlareBaseTableMap = FlareBaseTableMap> {
  readonly storage: StorageClient;
  readonly functions: FunctionsClient;
  private httpClient: HttpClient;
  private tokenManager: CookieTokenManager;
  private baseUrl: string;
  private core: DefaultDbApi;
  constructor(url: string, options: ServerClientOptions<Schema>) {
    if ('serviceKey' in options) {
      throw new TypeError('[FlareBase] SSR no longer accepts serviceKey. Use createAdminClient from @eslizn/flarebase/admin in trusted server code instead.');
    }
    this.baseUrl = url.replace(/\/$/, '');
    this.tokenManager = new CookieTokenManager(options.cookies, {
      cookieOptions: options.cookieOptions,
      authNamespace: options.authNamespace,
    });

    this.httpClient = new HttpClient({
      baseUrl: this.baseUrl,
      tokenManager: this.tokenManager,
      requestTimeoutMs: options.requestTimeoutMs,
    });

    this.core = new DefaultDbApi(new HttpClientAdapter(this.httpClient));
    this.storage = new StorageClient(this.httpClient, this.core);
    this.functions = new FunctionsClient(this.httpClient);
  }

  /** Open a configured table in the primary database. */
  table<Name extends Extract<keyof Schema, string>>(name: Name): TableRef<Schema[Name]>;
  table<T = Record<string, unknown>>(name: string): TableRef<T>;
  table<T = Record<string, unknown>>(name: string): TableRef<T> {
    return new TableRef<T>(this.core, name);
  }

  /**
   * Get the current authenticated user from the cookie token.
   * Decodes the JWT payload without server verification.
   * Returns null if no valid access token is present.
   */
  getUser(): ServerUser | null {
    const token = this.tokenManager.getAccessToken() as string | null;
    if (!token) return null;
    return decodeJwtPayload(token);
  }

  /**
   * Get the current session tokens.
   * Useful for passing tokens to client-side hydration.
   */
  getSession(): { accessToken: string | null; refreshToken: string | null } {
    return {
      accessToken: this.tokenManager.getAccessToken() as string | null,
      refreshToken: this.tokenManager.getRefreshToken(),
    };
  }

  /**
   * Set session tokens (e.g., after OAuth callback on the server).
   * Writes tokens to cookies for subsequent requests.
   */
  setSession(tokens: ITokenPair): void {
    this.tokenManager.setTokens(tokens);
  }

  /**
   * Clear session tokens (server-side sign out).
   * Removes token cookies.
   */
  clearSession(): void {
    this.tokenManager.clearTokens();
  }

}

// ─── JWT Decode (payload only, no verification) ───

function decodeJwtPayload(token: string): ServerUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    // Base64url decode the payload
    const payload = parts[1]
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    // Use TextDecoder for portable base64 decoding (Node 16+, Deno, Bun, Edge)
    const bytes = Uint8Array.from(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).atob(padded) as string,
      (c: string) => c.charCodeAt(0),
    );
    const json = new TextDecoder().decode(bytes);
    const data = JSON.parse(json) as Record<string, unknown>;
    if (!data || typeof data !== 'object') return null;

    const id = data.sub ?? data.id;
    if (typeof id !== 'string' || id.length === 0) return null;

    const user: ServerUser = { id };
    if (typeof data.email === 'string') user.email = data.email;
    if (typeof data.displayName === 'string') user.displayName = data.displayName;
    if (typeof data.avatarUrl === 'string') user.avatarUrl = data.avatarUrl;
    if (typeof data.role === 'string') user.role = data.role;
    if (typeof data.isAnonymous === 'boolean') user.isAnonymous = data.isAnonymous;
    if (typeof data.emailVisibility === 'string') user.emailVisibility = data.emailVisibility;
    if (data.custom && typeof data.custom === 'object') {
      user.custom = data.custom as Record<string, unknown>;
    }
    return user;
  } catch {
    return null;
  }
}
