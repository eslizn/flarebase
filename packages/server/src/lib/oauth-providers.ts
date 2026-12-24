/**
 * OAuth Provider Abstraction Layer
 *
 * Supports: Google, GitHub, Apple, Discord, Microsoft, Facebook, Kakao, Naver,
 *           X (Twitter), Reddit, Line, Slack, Spotify, Twitch, and generic OIDC.
 */

import { AppleOAuthProvider } from './oauth-providers/apple.js';
import {
  StandardOAuth2Provider,
  type OAuthProvider,
  type OAuthProviderConfig,
} from './oauth-providers/base.js';
import { BUILTIN_OAUTH2_SPECS } from './oauth-providers/builtin-specs.js';
import {
  OIDCGenericProvider,
  type OIDCProviderConfig,
} from './oauth-providers/oidc.js';

export {
  generatePKCE,
  isOAuthEmailVerified,
  type OAuthProvider,
  type OAuthProviderConfig,
  type OAuthTokens,
  type OAuthUserInfo,
} from './oauth-providers/base.js';
export { parseAppleIdToken } from './oauth-providers/apple.js';
export {
  assertOIDCUserInfoSubject,
  parseOIDCIdToken,
  prefetchOIDCDiscovery,
  validateOIDCProviderSecurity,
  verifyAppleIdToken,
  verifyOIDCIdToken,
  type OIDCProviderConfig,
} from './oauth-providers/oidc.js';

// ─── Provider Factory ───

const SUPPORTED_PROVIDERS = [
  'google', 'github', 'apple', 'discord',
  // M18: Additional providers
  'microsoft', 'facebook', 'kakao', 'naver', 'x', 'reddit', 'line', 'slack', 'spotify', 'twitch',
] as const;
export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number] | `oidc:${string}`;

/**
 * Check if a provider name is supported (built-in or OIDC federation).
 */
export function isSupportedProvider(name: string): name is SupportedProvider {
  if ((SUPPORTED_PROVIDERS as readonly string[]).includes(name)) return true;
  // OIDC federation: oidc:{name}
  if (/^oidc:[A-Za-z0-9._-]+$/.test(name)) return true;
  return false;
}

export function createOAuthProvider(name: SupportedProvider, config: OAuthProviderConfig): OAuthProvider {
  // OIDC federation: oidc:{name}
  if (name.startsWith('oidc:')) {
    const oidcConfig = config as OIDCProviderConfig;
    if (!oidcConfig.issuer) {
      throw new Error(`OIDC provider ${name} requires an 'issuer' in config.`);
    }
    return new OIDCGenericProvider(name, oidcConfig);
  }

  if (name === 'apple') {
    return new AppleOAuthProvider(config);
  }

  const spec = BUILTIN_OAUTH2_SPECS[name];
  if (spec) {
    return new StandardOAuth2Provider(spec, config);
  }

  throw new Error(`Unknown OAuth provider: ${name}`);
}

/**
 * Get OAuth provider config from a serialized config object.
 * Config format:
 *   - Built-in: auth.oauth.{provider}.clientId, auth.oauth.{provider}.clientSecret
 *   - OIDC: auth.oauth.oidc.{name}.clientId, auth.oauth.oidc.{name}.clientSecret, auth.oauth.oidc.{name}.issuer
 */
function parseOAuthConfigInput(
  flarebaseConfig: Record<string, unknown> | string | undefined,
): Record<string, unknown> | null {
  if (!flarebaseConfig) return null;
  if (typeof flarebaseConfig === 'string') {
    try {
      const parsed = JSON.parse(flarebaseConfig);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return flarebaseConfig;
}

export function getOAuthProviderConfig(
  flarebaseConfig: Record<string, unknown> | string | undefined,
  provider: SupportedProvider,
): OAuthProviderConfig | OIDCProviderConfig | null {
  const config = parseOAuthConfigInput(flarebaseConfig) as
    | {
        auth?: {
          oauth?: Record<string, unknown> & {
            oidc?: Record<string, { clientId?: string; clientSecret?: string; issuer?: string; scopes?: string[] }>;
          };
        };
      }
    | null;
  if (!config) return null;

  // OIDC federation: oidc:{name}
  if (provider.startsWith('oidc:')) {
    const oidcName = provider.slice(5); // Remove 'oidc:' prefix
    const oidcConfig = config?.auth?.oauth?.oidc?.[oidcName];
    if (!oidcConfig?.clientId || !oidcConfig?.clientSecret || !oidcConfig?.issuer) return null;
    return {
      clientId: oidcConfig.clientId,
      clientSecret: oidcConfig.clientSecret,
      issuer: oidcConfig.issuer,
      scopes: oidcConfig.scopes,
    } as OIDCProviderConfig;
  }

  const oauthConfig = config?.auth?.oauth?.[provider] as
    | { clientId?: string; clientSecret?: string }
    | undefined;
  if (!oauthConfig?.clientId || !oauthConfig?.clientSecret) return null;
  return { clientId: oauthConfig.clientId, clientSecret: oauthConfig.clientSecret };
}

/**
 * Get list of allowed OAuth providers from config (includes OIDC federation providers).
 */
export function getAllowedOAuthProviders(
  flarebaseConfig: Record<string, unknown> | string | undefined,
): SupportedProvider[] {
  const config = parseOAuthConfigInput(flarebaseConfig) as
    | { auth?: { allowedOAuthProviders?: string[] } }
    | null;
  if (!config) return [];
  const allowed = config?.auth?.allowedOAuthProviders;
  if (!Array.isArray(allowed)) return [];
  return allowed.filter((p: string) => isSupportedProvider(p)) as SupportedProvider[];
}
