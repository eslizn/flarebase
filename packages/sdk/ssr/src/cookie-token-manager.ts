/**
 * CookieTokenManager — ITokenManager implementation for SSR environments.
 *
 * Stores access/refresh tokens in httpOnly cookies instead of localStorage.
 * Works with any framework that provides a CookieStore interface
 * (Next.js cookies(), Nuxt useCookie, etc.).
 */

import { FlareBaseError, type ITokenManager, type ITokenPair } from '@flarebase/core';
import type { CookieStore, CookieOptions } from './types.js';

interface CookieTokenNames {
  accessToken: string;
  refreshToken: string;
}

export interface CookieTokenManagerOptions {
  cookieOptions?: Partial<CookieOptions>;
  authNamespace?: string;
}

type CookieTokenManagerInput = CookieTokenManagerOptions | Partial<CookieOptions>;

/** Default cookie options — secure, httpOnly, SameSite=Lax */
const DEFAULT_COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
};

function sanitizeCookieNamespace(namespace: string): string {
  return namespace
    .trim()
    .replace(/[^!#$%&'*+.^_`|~0-9A-Za-z-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function buildCookieTokenNames(authNamespace?: string): CookieTokenNames {
  const sanitizedNamespace = authNamespace ? sanitizeCookieNamespace(authNamespace) : '';
  if (!sanitizedNamespace) {
    return {
      accessToken: 'eb_access_token',
      refreshToken: 'eb_refresh_token',
    };
  }
  return {
    accessToken: `eb_${sanitizedNamespace}_access_token`,
    refreshToken: `eb_${sanitizedNamespace}_refresh_token`,
  };
}

function isCookieTokenManagerOptions(input: CookieTokenManagerInput): input is CookieTokenManagerOptions {
  return 'cookieOptions' in input || 'authNamespace' in input;
}

function normalizeCookieTokenManagerOptions(input: CookieTokenManagerInput = {}): CookieTokenManagerOptions {
  if (!isCookieTokenManagerOptions(input)) {
    return {
      cookieOptions: input,
    };
  }

  return input;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1];
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '=='.slice(0, (4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function getTokenMaxAge(token: string): number | null {
  const exp = decodeJwtPayload(token)?.exp;
  if (typeof exp !== 'number') return null;
  return Math.max(0, exp - Math.floor(Date.now() / 1000));
}

function isTokenExpired(token: string): boolean {
  const maxAge = getTokenMaxAge(token);
  if (maxAge === null) return true;
  return maxAge <= 0;
}

export class CookieTokenManager implements ITokenManager {
  private cookieOptions: CookieOptions;
  private cookieNames: CookieTokenNames;
  // Request-local overlay ensures intra-request reads reflect setTokens/invalidate/clear
  // even when backed by read-only SSR request cookies.
  private readonly cookieOverlay = new Map<string, string | null>();
  // Never share refresh work between SSR clients (each owns a request's cookies).
  private refreshing?: { token: string; result: Promise<string> };

  constructor(
    cookies: CookieStore,
    cookieOptions?: Partial<CookieOptions>,
  );
  constructor(
    cookies: CookieStore,
    options?: CookieTokenManagerOptions,
  );
  constructor(
    private cookies: CookieStore,
    input: CookieTokenManagerInput = {},
  ) {
    const options = normalizeCookieTokenManagerOptions(input);
    this.cookieOptions = { ...DEFAULT_COOKIE_OPTIONS, ...options.cookieOptions };
    this.cookieNames = buildCookieTokenNames(options.authNamespace);
  }

  private readCookie(name: string): string | null {
    if (this.cookieOverlay.has(name)) {
      return this.cookieOverlay.get(name) ?? null;
    }
    return this.cookies.get(name) ?? null;
  }

  private deleteCookie(name: string): void {
    const deleteOptions: Pick<CookieOptions, 'path' | 'domain'> = {};
    if (this.cookieOptions.path !== undefined) {
      deleteOptions.path = this.cookieOptions.path;
    }
    if (this.cookieOptions.domain !== undefined) {
      deleteOptions.domain = this.cookieOptions.domain;
    }
    this.cookies.delete(name, deleteOptions);
  }

  getAccessToken(
    refreshFn?: (refreshToken: string) => Promise<ITokenPair>,
  ): Promise<string | null> | string | null {
    const accessToken = this.readCookie(this.cookieNames.accessToken);

    // If we have an access token, return it directly
    if (accessToken && !isTokenExpired(accessToken)) return accessToken;
    if (accessToken && refreshFn) {
      this.cookieOverlay.set(this.cookieNames.accessToken, null);
      this.deleteCookie(this.cookieNames.accessToken);
    }

    // If no access token but we have a refresh token and a refresh function,
    // try to refresh
    const refreshToken = this.getRefreshToken();
    if (refreshToken && refreshFn) {
      if (this.refreshing?.token === refreshToken) return this.refreshing.result;
      const result: Promise<string> = Promise.resolve()
        .then(() => refreshFn(refreshToken))
        .then((tokens) => {
          if (this.refreshing?.result !== result || this.getRefreshToken() !== refreshToken) {
            throw new FlareBaseError(401, 'Auth state changed during refresh.', undefined, 'auth-state-changed');
          }
          this.setTokens(tokens);
          return tokens.accessToken;
        })
        .finally(() => {
          if (this.refreshing?.result === result) this.refreshing = undefined;
        });
      this.refreshing = { token: refreshToken, result };
      return result;
    }

    return null;
  }

  getRefreshToken(): string | null {
    return this.readCookie(this.cookieNames.refreshToken);
  }

  invalidateAccessToken(failedToken?: string): void {
    if (failedToken !== undefined && this.readCookie(this.cookieNames.accessToken) !== failedToken) {
      return;
    }
    this.cookieOverlay.set(this.cookieNames.accessToken, null);
    this.deleteCookie(this.cookieNames.accessToken);
  }

  setTokens(tokens: ITokenPair): void {
    this.refreshing = undefined;
    const accessMaxAge = getTokenMaxAge(tokens.accessToken) ?? 900;
    const refreshMaxAge = getTokenMaxAge(tokens.refreshToken) ?? 60 * 60 * 24 * 28;

    this.cookieOverlay.set(this.cookieNames.accessToken, tokens.accessToken);
    this.cookieOverlay.set(this.cookieNames.refreshToken, tokens.refreshToken);

    this.cookies.set(this.cookieNames.accessToken, tokens.accessToken, {
      ...this.cookieOptions,
      maxAge: accessMaxAge,
    });
    this.cookies.set(this.cookieNames.refreshToken, tokens.refreshToken, {
      ...this.cookieOptions,
      maxAge: refreshMaxAge,
    });
  }

  clearTokens(): void {
    this.refreshing = undefined;
    this.cookieOverlay.set(this.cookieNames.accessToken, null);
    this.cookieOverlay.set(this.cookieNames.refreshToken, null);
    this.deleteCookie(this.cookieNames.accessToken);
    this.deleteCookie(this.cookieNames.refreshToken);
  }
}
