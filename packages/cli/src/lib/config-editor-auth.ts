import { SyntaxKind, type ObjectLiteralExpression } from 'ts-morph';
import {
  ensureNestedBlock,
  loadAndParse,
  pruneEmptyNestedBlock,
  removeProperty,
  saveWithBackup,
  setBooleanProperty,
  setExpressionProperty,
  setNumberProperty,
  setStringArrayProperty,
  setStringProperty,
  type ConfigEditorOptions,
} from './config-editor-ast.js';

// ─── Auth Config Editing ───

export interface EditableOAuthProviderConfig {
  clientId?: string | null;
  clientSecret?: string | null;
  issuer?: string | null;
  scopes?: string[];
}

export interface EditableAuthSettings {
  emailAuth?: boolean;
  anonymousAuth?: boolean;
  allowedOAuthProviders?: string[];
  allowedRedirectUrls?: string[];
  session?: {
    accessTokenTTL?: string | null;
    refreshTokenTTL?: string | null;
    maxActiveSessions?: number | null;
  };
  magicLink?: {
    enabled?: boolean;
    autoCreate?: boolean;
    tokenTTL?: string | null;
  };
  emailOtp?: {
    enabled?: boolean;
    autoCreate?: boolean;
  };
  passkeys?: {
    enabled?: boolean;
    rpName?: string | null;
    rpID?: string | null;
    origin?: string[];
  };
  oauth?: Record<string, EditableOAuthProviderConfig>;
}

function normalizeEnvSegment(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function getOAuthEnvKey(
  provider: string,
  field: 'CLIENT_ID' | 'CLIENT_SECRET',
): string {
  if (provider.startsWith('oidc:')) {
    const oidcName = normalizeEnvSegment(provider.slice(5)) || 'CUSTOM';
    return `FLAREBASE_OIDC_${oidcName}_${field}`;
  }

  const providerName = normalizeEnvSegment(provider) || 'CUSTOM';
  return `FLAREBASE_OAUTH_${providerName}_${field}`;
}

function getAllowedOAuthProvidersExpression(): string {
  return `Array.from(new Set((process.env.FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)))`;
}

function hasOAuthValue(config: EditableOAuthProviderConfig): boolean {
  return (
    (typeof config.clientId === 'string' && config.clientId.trim().length > 0)
    || (typeof config.clientSecret === 'string' && config.clientSecret.trim().length > 0)
    || (typeof config.issuer === 'string' && config.issuer.trim().length > 0)
    || (Array.isArray(config.scopes) && config.scopes.some((scope) => scope.trim().length > 0))
  );
}

function hasSpreadBindingForKey(
  parent: ObjectLiteralExpression,
  key: string,
): boolean {
  return parent
    .getProperties()
    .some((prop) => prop.getKind() === SyntaxKind.SpreadAssignment && new RegExp(`\\b${key}\\s*:`).test(prop.getText()));
}

function getManagedOAuthBlock(
  configObj: ObjectLiteralExpression,
  authBlock: ObjectLiteralExpression,
): ObjectLiteralExpression | null {
  const oauthProperty = authBlock.getProperty('oauth');
  if (oauthProperty?.isKind(SyntaxKind.PropertyAssignment)) {
    const initializer = oauthProperty.getInitializer();
    if (initializer?.isKind(SyntaxKind.ObjectLiteralExpression)) {
      return initializer;
    }
    return null;
  }

  if (hasSpreadBindingForKey(authBlock, 'oauth')) {
    return null;
  }

  return ensureNestedBlock(configObj, ['auth', 'oauth']);
}

function setAllowedOAuthProvidersBinding(
  authBlock: ObjectLiteralExpression,
  allowedOAuthProviders: string[] | undefined,
): void {
  if (allowedOAuthProviders === undefined) return;
  if (hasSpreadBindingForKey(authBlock, 'allowedOAuthProviders')) return;

  setExpressionProperty(
    authBlock,
    'allowedOAuthProviders',
    getAllowedOAuthProvidersExpression(),
  );
}

function configureOAuthProviderBlock(
  providerBlock: ObjectLiteralExpression,
  provider: string,
  config: EditableOAuthProviderConfig,
): void {
  if (!provider.startsWith('oidc:')) {
    if (!hasOAuthValue(config)) {
      removeProperty(providerBlock, 'clientId');
      removeProperty(providerBlock, 'clientSecret');
      removeProperty(providerBlock, 'issuer');
      removeProperty(providerBlock, 'scopes');
      return;
    }

    setExpressionProperty(
      providerBlock,
      'clientId',
      `process.env.${getOAuthEnvKey(provider, 'CLIENT_ID')} ?? ''`,
    );
    setExpressionProperty(
      providerBlock,
      'clientSecret',
      `process.env.${getOAuthEnvKey(provider, 'CLIENT_SECRET')} ?? ''`,
    );
    removeProperty(providerBlock, 'issuer');
    removeProperty(providerBlock, 'scopes');
    return;
  }

  setExpressionProperty(
    providerBlock,
    'clientId',
    hasOAuthValue(config) ? `process.env.${getOAuthEnvKey(provider, 'CLIENT_ID')} ?? ''` : null,
  );
  setExpressionProperty(
    providerBlock,
    'clientSecret',
    hasOAuthValue(config) ? `process.env.${getOAuthEnvKey(provider, 'CLIENT_SECRET')} ?? ''` : null,
  );
  setStringProperty(providerBlock, 'issuer', config.issuer);
  setStringArrayProperty(providerBlock, 'scopes', config.scopes, { removeWhenEmpty: true });
}

export async function setAuthSettings(
  opts: ConfigEditorOptions,
  settings: EditableAuthSettings,
): Promise<void> {
  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const authBlock = ensureNestedBlock(configObj, ['auth']);

  setBooleanProperty(authBlock, 'emailAuth', settings.emailAuth);
  setBooleanProperty(authBlock, 'anonymousAuth', settings.anonymousAuth);
  setAllowedOAuthProvidersBinding(authBlock, settings.allowedOAuthProviders);
  setStringArrayProperty(authBlock, 'allowedRedirectUrls', settings.allowedRedirectUrls, {
    removeWhenEmpty: true,
  });

  if (settings.session) {
    const sessionBlock = ensureNestedBlock(configObj, ['auth', 'session']);
    setStringProperty(sessionBlock, 'accessTokenTTL', settings.session.accessTokenTTL);
    setStringProperty(sessionBlock, 'refreshTokenTTL', settings.session.refreshTokenTTL);
    setNumberProperty(sessionBlock, 'maxActiveSessions', settings.session.maxActiveSessions);
    pruneEmptyNestedBlock(configObj, ['auth', 'session']);
  }

  if (settings.magicLink) {
    const magicLinkBlock = ensureNestedBlock(configObj, ['auth', 'magicLink']);
    setBooleanProperty(magicLinkBlock, 'enabled', settings.magicLink.enabled);
    setBooleanProperty(magicLinkBlock, 'autoCreate', settings.magicLink.autoCreate);
    setStringProperty(magicLinkBlock, 'tokenTTL', settings.magicLink.tokenTTL);
    pruneEmptyNestedBlock(configObj, ['auth', 'magicLink']);
  }

  if (settings.emailOtp) {
    const emailOtpBlock = ensureNestedBlock(configObj, ['auth', 'emailOtp']);
    setBooleanProperty(emailOtpBlock, 'enabled', settings.emailOtp.enabled);
    setBooleanProperty(emailOtpBlock, 'autoCreate', settings.emailOtp.autoCreate);
    pruneEmptyNestedBlock(configObj, ['auth', 'emailOtp']);
  }

  if (settings.passkeys) {
    const passkeysBlock = ensureNestedBlock(configObj, ['auth', 'passkeys']);
    setBooleanProperty(passkeysBlock, 'enabled', settings.passkeys.enabled);
    setStringProperty(passkeysBlock, 'rpName', settings.passkeys.rpName);
    setStringProperty(passkeysBlock, 'rpID', settings.passkeys.rpID);
    setStringArrayProperty(passkeysBlock, 'origin', settings.passkeys.origin, { removeWhenEmpty: true });
    pruneEmptyNestedBlock(configObj, ['auth', 'passkeys']);
  }

  if (settings.oauth) {
    const oauthBlock = getManagedOAuthBlock(configObj, authBlock);

    for (const [provider, providerConfig] of Object.entries(settings.oauth)) {
      if (!oauthBlock && !provider.startsWith('oidc:')) {
        continue;
      }

      if (provider.startsWith('oidc:')) {
        const oidcName = provider.slice(5);
        if (!oauthBlock) {
          continue;
        }

        const oidcBlock = ensureNestedBlock(configObj, ['auth', 'oauth', 'oidc']);
        const providerBlock = ensureNestedBlock(oidcBlock, [oidcName]);
        configureOAuthProviderBlock(providerBlock, provider, providerConfig);
        if (providerBlock.getProperties().length === 0) {
          removeProperty(oidcBlock, oidcName);
        }
        continue;
      }

      if (!oauthBlock) continue;
      const providerBlock = ensureNestedBlock(oauthBlock, [provider]);
      configureOAuthProviderBlock(providerBlock, provider, providerConfig);
      if (providerBlock.getProperties().length === 0) {
        removeProperty(oauthBlock, provider);
      }
    }

    if (oauthBlock) {
      pruneEmptyNestedBlock(configObj, ['auth', 'oauth', 'oidc']);
      pruneEmptyNestedBlock(configObj, ['auth', 'oauth']);
    }
  }

  pruneEmptyNestedBlock(configObj, ['auth']);
  saveWithBackup(opts, sourceFile, formatting);
}
