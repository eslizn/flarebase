import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import {
  OAUTH_RESPONSE_MAX_BYTES,
  fetchOAuthResponse,
  isOAuthEmailVerified,
  type OAuthProvider,
  type OAuthProviderConfig,
  type OAuthTokens,
  type OAuthUserInfo,
} from './base.js';

// ─── OIDC Provider (Generic OpenID Connect, Phase 2 ⑦) ───

/**
 * Extended config for OIDC providers (adds issuer + optional scopes).
 */
export interface OIDCProviderConfig extends OAuthProviderConfig {
  issuer: string;
  scopes?: string[];
}

/**
 * OpenID Connect discovery document (subset of fields we use).
 */
interface OIDCDiscoveryDocument {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri?: string;
  issuer: string;
}

const appleJwks = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));
const OIDC_ASYMMETRIC_ALGORITHMS = [
  'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA',
];

function assertAuthorizedParty(payload: JWTPayload, clientId: string): void {
  const audiences = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (payload.azp !== undefined && payload.azp !== clientId) {
    throw new Error('OIDC id_token azp does not match client_id');
  }
  if (audiences.length > 1 && payload.azp !== clientId) {
    throw new Error('OIDC id_token azp does not match client_id');
  }
}

export async function verifyAppleIdToken(
  idToken: string,
  clientId: string,
  expectedNonce: string,
): Promise<OAuthUserInfo> {
  const { payload } = await jwtVerify(idToken, appleJwks, {
    issuer: 'https://appleid.apple.com',
    audience: clientId,
    algorithms: ['RS256'],
    requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub', 'nonce'],
  });
  assertAuthorizedParty(payload, clientId);
  if (payload.nonce !== expectedNonce) throw new Error('Apple id_token nonce mismatch');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('Apple id_token missing sub');
  return {
    providerUserId: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: isOAuthEmailVerified(payload.email_verified),
    displayName: null,
    avatarUrl: null,
    raw: payload,
  };
}

/**
 * In-memory cache for OIDC discovery documents (per Worker lifetime).
 * Avoids refetching on every request within the same Worker instance.
 */
const oidcDiscoveryCache = new Map<string, { doc: OIDCDiscoveryDocument; expiresAt: number }>();
const oidcJwksCache = new Map<string, {
  jwks: ReturnType<typeof createLocalJWKSet>;
  expiresAt: number;
  lastFetchedAt: number;
}>();
const OIDC_JWKS_REFETCH_COOLDOWN_MS = 30_000;
const OIDC_JSON_MAX_BYTES = OAUTH_RESPONSE_MAX_BYTES;

async function fetchOIDCResponse(url: string, init: RequestInit = {}): Promise<Response> {
  return fetchOAuthResponse(url, init);
}

async function readOIDCJson<T>(response: Response, label: string): Promise<T> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > OIDC_JSON_MAX_BYTES) {
    throw new Error(`OIDC ${label} response is too large`);
  }
  if (!response.body) throw new Error(`OIDC ${label} response body is missing`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > OIDC_JSON_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`OIDC ${label} response is too large`);
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`OIDC ${label} response is not valid JSON`);
  }
}

function canonicalIssuer(value: string): string {
  return value.replace(/\/$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function parseOIDCHttpsEndpoint(
  value: string,
  label: string,
  allowInsecureLoopback: boolean,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`OIDC ${label} must be an absolute URL`);
  }
  if (url.username || url.password) throw new Error(`OIDC ${label} must not contain userinfo`);
  if (url.protocol !== 'https:' && !(allowInsecureLoopback && url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error(`OIDC ${label} must use HTTPS`);
  }
  return url;
}

/** Validate issuer configuration before any discovery/network request. */
export function validateOIDCProviderSecurity(
  config: OIDCProviderConfig,
  release: boolean,
): void {
  parseOIDCHttpsEndpoint(config.issuer, 'issuer', !release);
}

async function fetchOIDCDiscovery(issuer: string): Promise<OIDCDiscoveryDocument> {
  const issuerUrl = parseOIDCHttpsEndpoint(issuer, 'issuer', true);
  const allowInsecureLoopback = issuerUrl.protocol === 'http:' && isLoopbackHost(issuerUrl.hostname);
  const cacheKey = issuer;
  const cached = oidcDiscoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.doc;
  }

  const discoveryUrl = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const resp = await fetchOIDCResponse(discoveryUrl, {
    headers: { Accept: 'application/json' },
  });

  if (!resp.ok) {
    throw new Error(`OIDC discovery failed for ${issuer}: ${resp.status} ${resp.statusText}`);
  }

  const doc = await readOIDCJson<OIDCDiscoveryDocument>(resp, 'discovery');
  if (!doc.authorization_endpoint || !doc.token_endpoint) {
    throw new Error(`OIDC discovery document missing required endpoints for ${issuer}`);
  }
  if (canonicalIssuer(doc.issuer) !== canonicalIssuer(issuer)) {
    throw new Error(`OIDC discovery issuer mismatch for ${issuer}`);
  }
  parseOIDCHttpsEndpoint(doc.authorization_endpoint, 'authorization_endpoint', allowInsecureLoopback);
  parseOIDCHttpsEndpoint(doc.token_endpoint, 'token_endpoint', allowInsecureLoopback);
  if (doc.userinfo_endpoint) {
    parseOIDCHttpsEndpoint(doc.userinfo_endpoint, 'userinfo_endpoint', allowInsecureLoopback);
  }
  if (doc.jwks_uri) parseOIDCHttpsEndpoint(doc.jwks_uri, 'jwks_uri', allowInsecureLoopback);

  // Cache for 1 hour
  oidcDiscoveryCache.set(cacheKey, { doc, expiresAt: Date.now() + 3600_000 });
  return doc;
}

async function fetchOIDCJwks(jwksUri: string): Promise<{
  jwks: ReturnType<typeof createLocalJWKSet>;
  expiresAt: number;
  lastFetchedAt: number;
}> {
  const response = await fetchOIDCResponse(jwksUri, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`OIDC JWKS request failed: ${response.status}`);
  const document = await readOIDCJson<JSONWebKeySet>(response, 'JWKS');
  if (!document || !Array.isArray(document.keys) || document.keys.length === 0) {
    throw new Error('OIDC JWKS response does not contain keys');
  }
  const now = Date.now();
  const entry = {
    jwks: createLocalJWKSet(document),
    expiresAt: now + 3600_000,
    lastFetchedAt: now,
  };
  oidcJwksCache.set(jwksUri, entry);
  return entry;
}

export async function verifyOIDCIdToken(
  idToken: string,
  config: OIDCProviderConfig,
  expectedNonce: string,
): Promise<JWTPayload> {
  const discovery = await fetchOIDCDiscovery(config.issuer);
  if (!discovery.jwks_uri) throw new Error('OIDC discovery document missing jwks_uri');
  let cachedJwks = oidcJwksCache.get(discovery.jwks_uri);
  if (!cachedJwks || cachedJwks.expiresAt <= Date.now()) {
    cachedJwks = await fetchOIDCJwks(discovery.jwks_uri);
  }
  const verifyOptions = {
    issuer: discovery.issuer,
    audience: config.clientId,
    algorithms: OIDC_ASYMMETRIC_ALGORITHMS,
    requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub', 'nonce'],
  };
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, cachedJwks.jwks, verifyOptions));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (
      code === 'ERR_JWKS_NO_MATCHING_KEY'
      && Date.now() - cachedJwks.lastFetchedAt >= OIDC_JWKS_REFETCH_COOLDOWN_MS
    ) {
      cachedJwks = await fetchOIDCJwks(discovery.jwks_uri);
      ({ payload } = await jwtVerify(idToken, cachedJwks.jwks, verifyOptions));
    } else {
      throw err;
    }
  }
  assertAuthorizedParty(payload, config.clientId);
  if (payload.nonce !== expectedNonce) throw new Error('OIDC id_token nonce mismatch');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('OIDC id_token missing sub');
  return payload;
}

export function assertOIDCUserInfoSubject(
  payload: JWTPayload,
  userInfo: Pick<OAuthUserInfo, 'providerUserId'>,
): void {
  if (userInfo.providerUserId !== payload.sub) {
    throw new Error('OIDC id_token and userinfo subject mismatch');
  }
}

/**
 * Decode OIDC claims for compatibility tooling. Auth routes use
 * verifyOIDCIdToken() plus the authenticated userinfo endpoint.
 */
export function parseOIDCIdToken(idToken: string): OAuthUserInfo {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid OIDC id_token');
  const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
  return {
    providerUserId: payload.sub as string,
    email: (payload.email as string) || null,
    emailVerified: isOAuthEmailVerified(payload.email_verified),
    displayName: (payload.name as string) || (payload.preferred_username as string) || null,
    avatarUrl: (payload.picture as string) || null,
    raw: payload,
  };
}

export class OIDCGenericProvider implements OAuthProvider {
  readonly name: string;
  private discovery: OIDCDiscoveryDocument | null = null;

  constructor(
    providerName: string,
    private config: OIDCProviderConfig,
  ) {
    this.name = providerName;
  }

  private async getDiscovery(): Promise<OIDCDiscoveryDocument> {
    if (!this.discovery) {
      this.discovery = await fetchOIDCDiscovery(this.config.issuer);
    }
    return this.discovery;
  }

  getAuthorizationUrl(state: string, redirectUri: string, codeChallenge?: string): string {
    // For OIDC, we need the discovery document synchronously in getAuthorizationUrl.
    // We'll use a cached discovery doc if available, otherwise fall back to issuer + /authorize.
    const cached = oidcDiscoveryCache.get(this.config.issuer);
    const authEndpoint = cached?.doc?.authorization_endpoint
      || `${this.config.issuer.replace(/\/$/, '')}/authorize`;

    const scopes = this.config.scopes || ['openid', 'email', 'profile'];
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      nonce: state,
    });
    if (codeChallenge) {
      params.set('code_challenge', codeChallenge);
      params.set('code_challenge_method', 'S256');
    }
    return `${authEndpoint}?${params}`;
  }

  async exchangeCode(code: string, redirectUri: string, codeVerifier?: string): Promise<OAuthTokens> {
    const discovery = await this.getDiscovery();

    const bodyParams: Record<string, string> = {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    };
    if (codeVerifier) {
      bodyParams.code_verifier = codeVerifier;
    }

    const resp = await fetchOIDCResponse(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(bodyParams),
    });

    if (!resp.ok) {
      // Provider bodies can echo codes, client credentials, or bearer tokens.
      // Never propagate them into application logs or top-level error JSON.
      throw new Error(`OIDC token exchange failed: ${resp.status}`);
    }

    const data = await readOIDCJson<Record<string, unknown>>(resp, 'token');
    return {
      accessToken: data.access_token as string,
      tokenType: (data.token_type as string) || 'Bearer',
      idToken: data.id_token as string | undefined,
      refreshToken: data.refresh_token as string | undefined,
      expiresIn: data.expires_in as number | undefined,
    };
  }

  async getUserInfo(accessToken: string): Promise<OAuthUserInfo> {
    const discovery = await this.getDiscovery();

    if (!discovery.userinfo_endpoint) {
      throw new Error(`OIDC provider ${this.name} does not have a userinfo endpoint`);
    }

    const resp = await fetchOIDCResponse(discovery.userinfo_endpoint, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!resp.ok) {
      throw new Error(`OIDC userinfo failed: ${resp.status}`);
    }

    const data = await readOIDCJson<Record<string, unknown>>(resp, 'userinfo');
    return {
      providerUserId: data.sub as string,
      email: (data.email as string) || null,
      emailVerified: isOAuthEmailVerified(data.email_verified),
      displayName: (data.name as string) || (data.preferred_username as string) || null,
      avatarUrl: (data.picture as string) || null,
      raw: data,
    };
  }
}

/**
 * Pre-fetch OIDC discovery document before calling getAuthorizationUrl().
 * This is needed because getAuthorizationUrl() is synchronous.
 */
export async function prefetchOIDCDiscovery(issuer: string): Promise<void> {
  await fetchOIDCDiscovery(issuer);
}
