import {
  fetchOAuthResponse,
  isOAuthEmailVerified,
  type OAuthProvider,
  type OAuthProviderConfig,
  type OAuthTokens,
  type OAuthUserInfo,
} from './base.js';

// ─── Apple OAuth ───

export class AppleOAuthProvider implements OAuthProvider {
  readonly name = 'apple';
  constructor(private config: OAuthProviderConfig) {}

  getAuthorizationUrl(state: string, redirectUri: string): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'name email',
      state,
      nonce: state,
      response_mode: 'form_post',
    });
    return `https://appleid.apple.com/auth/authorize?${params}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<OAuthTokens> {
    const resp = await fetchOAuthResponse('https://appleid.apple.com/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    if (!resp.ok) throw new Error(`Apple token exchange failed: ${resp.status}`);
    const data = await resp.json() as Record<string, unknown>;
    return {
      accessToken: data.access_token as string,
      tokenType: data.token_type as string,
      idToken: data.id_token as string | undefined,
    };
  }

  async getUserInfo(accessToken: string): Promise<OAuthUserInfo> {
    // Apple provides user info in the id_token, not a separate API
    // The id_token is already returned from exchangeCode
    // For Apple, we need the id_token from the token response
    // This is handled in the callback route which passes idToken
    void accessToken;
    throw new Error('Apple getUserInfo should use id_token parsing instead');
  }
}

/** Decode Apple claims for compatibility tooling. Auth routes use verifyAppleIdToken(). */
export function parseAppleIdToken(idToken: string): OAuthUserInfo {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid Apple id_token');
  const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
  return {
    providerUserId: payload.sub as string,
    email: (payload.email as string) || null,
    emailVerified: isOAuthEmailVerified(payload.email_verified),
    displayName: null, // Apple sends name only on first sign-in via form_post body
    avatarUrl: null,
    raw: payload,
  };
}
