export interface OAuthUserInfo {
  providerUserId: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  avatarUrl: string | null;
  raw: Record<string, unknown>;
}

export interface OAuthTokens {
  accessToken: string;
  tokenType: string;
  idToken?: string;
  refreshToken?: string;
  expiresIn?: number;
}

export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
}

export interface OAuthProvider {
  name: string;
  getAuthorizationUrl(
    state: string,
    redirectUri: string,
    codeChallenge?: string,
  ): string;
  exchangeCode(
    code: string,
    redirectUri: string,
    codeVerifier?: string,
  ): Promise<OAuthTokens>;
  getUserInfo(accessToken: string): Promise<OAuthUserInfo>;
}

const OAUTH_FETCH_TIMEOUT_MS = 10_000;
export const OAUTH_RESPONSE_MAX_BYTES = 1024 * 1024;

/** Bound every provider request across headers and body, and reject redirects. */
export async function fetchOAuthResponse(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OAUTH_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      // Cloudflare Workers implements only `follow` and `manual`. Manual mode
      // plus an explicit 3xx rejection gives us the same no-redirect SSRF
      // boundary without relying on a Fetch option the production runtime
      // rejects before issuing the request.
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      response.body?.cancel().catch(() => undefined);
      throw new Error('OAuth provider redirects are not allowed');
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > OAUTH_RESPONSE_MAX_BYTES) {
      throw new Error('OAuth provider response is too large');
    }
    if (!response.body) return response;

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > OAUTH_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('OAuth provider response is too large');
      }
      chunks.push(value);
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Accept only the boolean/standard string representation of verified=true. */
export function isOAuthEmailVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

export function safeProviderErrorCode(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value)
    ? value
    : 'provider_error';
}

// ─── PKCE Helper ───

export async function generatePKCE(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  const codeVerifier = base64urlEncode(array);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64urlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

function base64urlEncode(buffer: Uint8Array): string {
  const str = btoa(String.fromCharCode(...buffer));
  return str.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ─── Declarative OAuth2 Base Provider ───

export interface OAuth2ProviderSpec {
  readonly name: string;
  readonly label: string;
  readonly authUrl: string;
  readonly tokenUrl: string;
  readonly scope?: string;
  /** Omit `response_type=code` for providers like GitHub. Default: true. */
  readonly includeResponseType?: boolean;
  readonly extraAuthParams?: Record<string, string>;
  /** `'optional'` adds code_challenge+method when provided; `'required'` always sets method. */
  readonly pkce?: 'none' | 'optional' | 'required';
  /** Token request authentication style. Default: `'body'`. */
  readonly tokenAuth?: 'body' | 'basic' | 'basic-and-client-id';
  readonly tokenBodyFormat?: 'form' | 'json';
  readonly includeGrantType?: boolean;
  readonly includeRedirectUriInToken?: boolean;
  readonly tokenExtraBody?: Record<string, string>;
  readonly tokenHeaders?: Record<string, string>;
  readonly defaultTokenType?: string;
  readonly includeIdToken?: boolean;
  readonly includeRefreshToken?: boolean;
  readonly includeExpiresIn?: boolean;
  readonly parseExpiresIn?: (value: unknown) => number | undefined;
  readonly checkTokenError?: (data: Record<string, unknown>, label: string) => void;
  readonly userInfoUrl?: string;
  readonly userInfoErrorLabel?: string;
  readonly userInfoHeaders?: (accessToken: string, config: OAuthProviderConfig) => Record<string, string>;
  readonly parseUserInfo?: (data: Record<string, unknown>, label: string) => OAuthUserInfo;
  readonly fetchUserInfo?: (accessToken: string, config: OAuthProviderConfig) => Promise<OAuthUserInfo>;
}

/** Shared OAuth 2.0 implementation driven by declarative provider specs. */
export class StandardOAuth2Provider implements OAuthProvider {
  readonly name: string;

  constructor(
    private readonly spec: OAuth2ProviderSpec,
    private readonly config: OAuthProviderConfig,
  ) {
    this.name = spec.name;
  }

  getAuthorizationUrl(state: string, redirectUri: string, codeChallenge?: string): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: redirectUri,
    });
    if (this.spec.includeResponseType !== false) {
      params.set('response_type', 'code');
    }
    if (this.spec.scope) {
      params.set('scope', this.spec.scope);
    }
    params.set('state', state);
    if (this.spec.extraAuthParams) {
      for (const [key, value] of Object.entries(this.spec.extraAuthParams)) {
        params.set(key, value);
      }
    }
    if (this.spec.pkce === 'required') {
      params.set('code_challenge_method', 'S256');
      if (codeChallenge) params.set('code_challenge', codeChallenge);
    } else if (this.spec.pkce === 'optional' && codeChallenge) {
      params.set('code_challenge', codeChallenge);
      params.set('code_challenge_method', 'S256');
    }
    return `${this.spec.authUrl}?${params}`;
  }

  async exchangeCode(code: string, redirectUri: string, codeVerifier?: string): Promise<OAuthTokens> {
    const tokenAuth = this.spec.tokenAuth ?? 'body';
    const bodyFormat = this.spec.tokenBodyFormat ?? 'form';
    const headers: Record<string, string> = {
      'Content-Type': bodyFormat === 'json'
        ? 'application/json'
        : 'application/x-www-form-urlencoded',
      ...this.spec.tokenHeaders,
    };

    const body: Record<string, string> = { code };
    if (tokenAuth === 'body' || tokenAuth === 'basic-and-client-id') {
      body.client_id = this.config.clientId;
    }
    if (tokenAuth === 'body') {
      body.client_secret = this.config.clientSecret;
    } else {
      const credentials = btoa(`${this.config.clientId}:${this.config.clientSecret}`);
      headers.Authorization = `Basic ${credentials}`;
    }
    if (this.spec.includeRedirectUriInToken !== false) {
      body.redirect_uri = redirectUri;
    }
    if (this.spec.includeGrantType !== false) {
      body.grant_type = 'authorization_code';
    }
    if (this.spec.tokenExtraBody) {
      Object.assign(body, this.spec.tokenExtraBody);
    }
    if (codeVerifier && this.spec.pkce && this.spec.pkce !== 'none') {
      body.code_verifier = codeVerifier;
    }

    const resp = await fetchOAuthResponse(this.spec.tokenUrl, {
      method: 'POST',
      headers,
      body: bodyFormat === 'json' ? JSON.stringify(body) : new URLSearchParams(body),
    });
    if (!resp.ok) throw new Error(`${this.spec.label} token exchange failed: ${resp.status}`);
    const data = await resp.json() as Record<string, unknown>;
    this.spec.checkTokenError?.(data, this.spec.label);

    const tokens: OAuthTokens = {
      accessToken: data.access_token as string,
      tokenType: (data.token_type as string) || this.spec.defaultTokenType || (data.token_type as string),
    };
    if (this.spec.includeIdToken) {
      tokens.idToken = data.id_token as string | undefined;
    }
    if (this.spec.includeRefreshToken) {
      tokens.refreshToken = data.refresh_token as string | undefined;
    }
    if (this.spec.includeExpiresIn) {
      tokens.expiresIn = this.spec.parseExpiresIn
        ? this.spec.parseExpiresIn(data.expires_in)
        : (data.expires_in as number | undefined);
    }
    return tokens;
  }

  async getUserInfo(accessToken: string): Promise<OAuthUserInfo> {
    if (this.spec.fetchUserInfo) {
      return this.spec.fetchUserInfo(accessToken, this.config);
    }
    if (!this.spec.userInfoUrl || !this.spec.parseUserInfo) {
      throw new Error(`${this.spec.label} userinfo is not configured`);
    }
    const headers: Record<string, string> = this.spec.userInfoHeaders
      ? this.spec.userInfoHeaders(accessToken, this.config)
      : { Authorization: `Bearer ${accessToken}` };
    const resp = await fetchOAuthResponse(this.spec.userInfoUrl, { headers });
    const errorLabel = this.spec.userInfoErrorLabel ?? 'user API';
    if (!resp.ok) throw new Error(`${this.spec.label} ${errorLabel} failed: ${resp.status}`);
    const data = await resp.json() as Record<string, unknown>;
    return this.spec.parseUserInfo(data, this.spec.label);
  }
}
