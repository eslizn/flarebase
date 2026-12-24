import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import { FlareBaseError } from '@flarebase/shared';
import { parseDuration as parseAuthDuration } from '../../lib/jwt.js';
import { parseConfig } from '../../lib/runtime-config.js';
import {
  deleteRuntimeSettings,
  getCachedRuntimeSettings,
  hydrateRuntimeSettings,
  saveRuntimeSetting,
  type RuntimeOAuthSettingsData,
} from '../../lib/runtime-settings.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { normalizeNullableStringField } from './shared.js';

const BUILTIN_OAUTH_PROVIDERS = [
  'google', 'github', 'apple', 'discord', 'microsoft', 'facebook',
  'kakao', 'naver', 'x', 'reddit', 'line', 'slack', 'spotify', 'twitch',
] as const;

function assertOptionalAuthDuration(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    parseAuthDuration(trimmed);
  } catch {
    throw new FlareBaseError(
      400,
      `${label} must be a duration such as 15m, 2h, or 7d.`,
      undefined,
      'validation-failed',
    );
  }
  return trimmed;
}

function assertValidRedirectUrlEntry(entry: string, release: boolean): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    throw new FlareBaseError(400, 'Redirect URL entries cannot be empty.', undefined, 'validation-failed');
  }
  const probe = trimmed.endsWith('/*') ? `${trimmed.slice(0, -1)}` : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(probe);
  } catch {
    throw new FlareBaseError(400, `Invalid redirect URL '${entry}'.`, undefined, 'validation-failed');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new FlareBaseError(400, `Invalid redirect URL '${entry}'.`, undefined, 'validation-failed');
  }
  if (parsed.hostname.includes('*')) {
    throw new FlareBaseError(400, `Wildcard hostnames are not allowed in redirect URL '${entry}'.`, undefined, 'validation-failed');
  }
  if (release && parsed.protocol !== 'https:') {
    throw new FlareBaseError(
      400,
      `Redirect URL '${entry}' must use https:// in release mode.`,
      undefined,
      'validation-failed',
    );
  }
  return trimmed;
}

function assertValidPasskeyOrigin(entry: string, release: boolean): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    throw new FlareBaseError(400, 'Passkey origin entries cannot be empty.', undefined, 'validation-failed');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FlareBaseError(400, `Invalid passkey origin '${entry}'.`, undefined, 'validation-failed');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username
    || parsed.password
    || parsed.hostname.includes('*')
    || (parsed.pathname !== '' && parsed.pathname !== '/')
    || parsed.search
    || parsed.hash
  ) {
    throw new FlareBaseError(400, `Invalid passkey origin '${entry}'.`, undefined, 'validation-failed');
  }
  if (release && parsed.protocol !== 'https:') {
    throw new FlareBaseError(
      400,
      `Passkey origin '${entry}' must use https:// in release mode.`,
      undefined,
      'validation-failed',
    );
  }
  return parsed.origin;
}

function buildAuthSettingsResponse(env: Env) {
  const config = parseConfig(env);
  const snapshot = getCachedRuntimeSettings(env);
  const authConfig = config.auth ?? {};
  const passkeysOrigin = Array.isArray(authConfig.passkeys?.origin)
    ? authConfig.passkeys.origin
    : authConfig.passkeys?.origin
      ? [authConfig.passkeys.origin]
      : [];

  const oauth: Record<string, { clientId: string | null; hasClientSecret: boolean }> = {};
  for (const provider of BUILTIN_OAUTH_PROVIDERS) {
    const entry = authConfig.oauth?.[provider] as { clientId?: unknown; clientSecret?: unknown } | undefined;
    const clientId = typeof entry?.clientId === 'string' && entry.clientId.trim().length > 0
      ? entry.clientId.trim()
      : null;
    const hasClientSecret = typeof entry?.clientSecret === 'string' && entry.clientSecret.trim().length > 0;
    oauth[provider] = { clientId, hasClientSecret };
  }

  const wechat = authConfig.miniPrograms?.wechat;
  const wechatAppId = typeof wechat?.appId === 'string' && wechat.appId.trim().length > 0
    ? wechat.appId.trim()
    : null;
  const wechatHasAppSecret = typeof wechat?.appSecret === 'string' && wechat.appSecret.trim().length > 0;

  return {
    source: snapshot?.auth || snapshot?.authOAuth ? ('runtime' as const) : ('config' as const),
    providers: Array.isArray(authConfig.allowedOAuthProviders) ? authConfig.allowedOAuthProviders : [],
    emailAuth: authConfig.emailAuth !== false,
    anonymousAuth: Boolean(authConfig.anonymousAuth),
    phoneAuth: Boolean(authConfig.phoneAuth),
    allowedRedirectUrls: Array.isArray(authConfig.allowedRedirectUrls) ? authConfig.allowedRedirectUrls : [],
    session: {
      accessTokenTTL: authConfig.session?.accessTokenTTL ?? null,
      refreshTokenTTL: authConfig.session?.refreshTokenTTL ?? null,
      maxActiveSessions: typeof authConfig.session?.maxActiveSessions === 'number'
        ? authConfig.session.maxActiveSessions
        : null,
      cookie: {
        enabled: authConfig.session?.cookie?.enabled === true,
        name: authConfig.session?.cookie?.name ?? null,
        sameSite: authConfig.session?.cookie?.sameSite ?? 'strict',
      },
    },
    magicLink: {
      enabled: Boolean(authConfig.magicLink?.enabled),
      autoCreate: authConfig.magicLink?.autoCreate !== false,
      tokenTTL: authConfig.magicLink?.tokenTTL ?? null,
    },
    emailOtp: {
      enabled: Boolean(authConfig.emailOtp?.enabled),
      autoCreate: authConfig.emailOtp?.autoCreate !== false,
    },
    mfa: {
      totp: Boolean(authConfig.mfa?.totp),
    },
    passwordPolicy: {
      minLength: typeof authConfig.passwordPolicy?.minLength === 'number'
        ? authConfig.passwordPolicy.minLength
        : null,
      requireUppercase: Boolean(authConfig.passwordPolicy?.requireUppercase),
      requireLowercase: Boolean(authConfig.passwordPolicy?.requireLowercase),
      requireNumber: Boolean(authConfig.passwordPolicy?.requireNumber),
      requireSpecial: Boolean(authConfig.passwordPolicy?.requireSpecial),
      checkLeaked: Boolean(authConfig.passwordPolicy?.checkLeaked),
    },
    passkeys: {
      enabled: Boolean(authConfig.passkeys?.enabled),
      rpName: authConfig.passkeys?.rpName ?? null,
      rpID: authConfig.passkeys?.rpID ?? null,
      origin: passkeysOrigin,
    },
    oauth,
    miniPrograms: {
      wechat: {
        enabled: Boolean(wechat?.enabled),
        appId: wechatAppId,
        hasAppSecret: wechatHasAppSecret,
      },
    },
  };
}

function emptyAuthSettingsResponse() {
  const oauth: Record<string, { clientId: string | null; hasClientSecret: boolean }> = {};
  for (const provider of BUILTIN_OAUTH_PROVIDERS) {
    oauth[provider] = { clientId: null, hasClientSecret: false };
  }
  return {
    source: 'config' as const,
    providers: [],
    emailAuth: true,
    anonymousAuth: false,
    phoneAuth: false,
    allowedRedirectUrls: [],
    session: {
      accessTokenTTL: null,
      refreshTokenTTL: null,
      maxActiveSessions: null,
      cookie: {
        enabled: false,
        name: null,
        sameSite: 'strict',
      },
    },
    magicLink: {
      enabled: false,
      autoCreate: true,
      tokenTTL: null,
    },
    emailOtp: {
      enabled: false,
      autoCreate: true,
    },
    mfa: {
      totp: false,
    },
    passwordPolicy: {
      minLength: null,
      requireUppercase: false,
      requireLowercase: false,
      requireNumber: false,
      requireSpecial: false,
      checkLeaked: false,
    },
    passkeys: {
      enabled: false,
      rpName: null,
      rpID: null,
      origin: [],
    },
    oauth,
    miniPrograms: {
      wechat: {
        enabled: false,
        appId: null,
        hasAppSecret: false,
      },
    },
  };
}


export function registerAdminAuthSettingsRoutes(api: RelaxedInstance<HonoEnv>): void {
  // GET /admin/api/data/auth/settings — auth & provider settings
  const adminGetAuthSettings = createRoute({
    operationId: 'adminGetAuthSettings',
    method: 'get',
    path: '/auth/settings',
    tags: ['admin'],
    summary: 'Get auth and provider settings',
    responses: {
      200: { description: 'Auth settings', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetAuthSettings, (c) => {
    try {
      return c.json(buildAuthSettingsResponse(c.env));
    } catch {
      return c.json(emptyAuthSettingsResponse());
    }
  });

  const authSettingsUpdateSchema = z.strictObject({
    emailAuth: z.boolean().optional(),
    anonymousAuth: z.boolean().optional(),
    phoneAuth: z.boolean().optional(),
    allowedOAuthProviders: z.array(z.string()).optional(),
    allowedRedirectUrls: z.array(z.string()).optional(),
    session: z.strictObject({
      accessTokenTTL: z.string().nullable().optional(),
      refreshTokenTTL: z.string().nullable().optional(),
      maxActiveSessions: z.number().int().min(0).max(1000).nullable().optional(),
    }).optional(),
    magicLink: z.strictObject({
      enabled: z.boolean().optional(),
      autoCreate: z.boolean().optional(),
      tokenTTL: z.string().nullable().optional(),
    }).optional(),
    emailOtp: z.strictObject({
      enabled: z.boolean().optional(),
      autoCreate: z.boolean().optional(),
    }).optional(),
    mfa: z.strictObject({
      totp: z.boolean().optional(),
    }).optional(),
    passwordPolicy: z.strictObject({
      minLength: z.number().int().min(1).max(256).nullable().optional(),
      requireUppercase: z.boolean().optional(),
      requireLowercase: z.boolean().optional(),
      requireNumber: z.boolean().optional(),
      requireSpecial: z.boolean().optional(),
      checkLeaked: z.boolean().optional(),
    }).optional(),
    passkeys: z.strictObject({
      enabled: z.boolean().optional(),
      rpName: z.string().nullable().optional(),
      rpID: z.string().nullable().optional(),
      origin: z.array(z.string()).optional(),
    }).optional(),
    oauth: z.record(z.string(), z.strictObject({
      clientId: z.string().nullable().optional(),
      clientSecret: z.string().nullable().optional(),
    })).optional(),
    miniPrograms: z.strictObject({
      wechat: z.strictObject({
        enabled: z.boolean().optional(),
        appId: z.string().nullable().optional(),
        appSecret: z.string().nullable().optional(),
      }).optional(),
    }).optional(),
  });

  type AuthSettingsUpdateInput = z.infer<typeof authSettingsUpdateSchema>;

  // PUT /admin/api/data/auth/settings — save runtime auth settings to D1
  const adminUpdateAuthSettings = createRoute({
    operationId: 'adminUpdateAuthSettings',
    method: 'put',
    path: '/auth/settings',
    tags: ['admin'],
    summary: 'Update runtime auth settings',
    request: {
      body: {
        content: { 'application/json': { schema: authSettingsUpdateSchema } },
        required: true,
      },
    },
    responses: {
      200: { description: 'Updated auth settings', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminUpdateAuthSettings, async (c) => {
    const body = await c.req.json<AuthSettingsUpdateInput>();
    const currentConfig = parseConfig(c.env);
    const release = currentConfig.release === true;
    const snapshot = await hydrateRuntimeSettings(c.env, { force: true });
    const existingAuth = snapshot?.auth ?? {};
    const existingOAuth = snapshot?.authOAuth ?? {};

    const nextAuth: NonNullable<typeof snapshot>['auth'] = {
      ...existingAuth,
    };

    if (body.emailAuth !== undefined) nextAuth.emailAuth = body.emailAuth;
    if (body.anonymousAuth !== undefined) nextAuth.anonymousAuth = body.anonymousAuth;
    if (body.phoneAuth !== undefined) nextAuth.phoneAuth = body.phoneAuth;

    if (body.allowedOAuthProviders !== undefined) {
      const normalizedProviders: string[] = [];
      for (const provider of body.allowedOAuthProviders) {
        const trimmed = provider.trim();
        const isBuiltin = (BUILTIN_OAUTH_PROVIDERS as readonly string[]).includes(trimmed);
        const isOidc = /^oidc:[A-Za-z0-9._-]+$/.test(trimmed);
        if (!isBuiltin && !isOidc) {
          throw new FlareBaseError(400, `Unsupported OAuth provider '${provider}'.`, undefined, 'validation-failed');
        }
        if (!normalizedProviders.includes(trimmed)) {
          normalizedProviders.push(trimmed);
        }
      }
      nextAuth.allowedOAuthProviders = normalizedProviders;
    }

    if (body.allowedRedirectUrls !== undefined) {
      nextAuth.allowedRedirectUrls = body.allowedRedirectUrls.map((entry) =>
        assertValidRedirectUrlEntry(entry, release),
      );
    }

    if (body.session) {
      const accessTokenTTL = assertOptionalAuthDuration(body.session.accessTokenTTL, 'session.accessTokenTTL');
      const refreshTokenTTL = assertOptionalAuthDuration(body.session.refreshTokenTTL, 'session.refreshTokenTTL');
      nextAuth.session = {
        ...(existingAuth.session ?? {}),
        ...(accessTokenTTL !== undefined ? { accessTokenTTL } : {}),
        ...(refreshTokenTTL !== undefined ? { refreshTokenTTL } : {}),
        ...(body.session.maxActiveSessions !== undefined
          ? { maxActiveSessions: body.session.maxActiveSessions }
          : {}),
      };
    }

    if (body.magicLink) {
      const tokenTTL = assertOptionalAuthDuration(body.magicLink.tokenTTL, 'magicLink.tokenTTL');
      nextAuth.magicLink = {
        ...(existingAuth.magicLink ?? {}),
        ...(body.magicLink.enabled !== undefined ? { enabled: body.magicLink.enabled } : {}),
        ...(body.magicLink.autoCreate !== undefined ? { autoCreate: body.magicLink.autoCreate } : {}),
        ...(tokenTTL !== undefined ? { tokenTTL } : {}),
      };
    }

    if (body.emailOtp) {
      nextAuth.emailOtp = {
        ...(existingAuth.emailOtp ?? {}),
        ...(body.emailOtp.enabled !== undefined ? { enabled: body.emailOtp.enabled } : {}),
        ...(body.emailOtp.autoCreate !== undefined ? { autoCreate: body.emailOtp.autoCreate } : {}),
      };
    }

    if (body.mfa) {
      nextAuth.mfa = {
        ...(existingAuth.mfa ?? {}),
        ...(body.mfa.totp !== undefined ? { totp: body.mfa.totp } : {}),
      };
    }

    if (body.passwordPolicy) {
      nextAuth.passwordPolicy = {
        ...(existingAuth.passwordPolicy ?? {}),
        ...(body.passwordPolicy.minLength !== undefined ? { minLength: body.passwordPolicy.minLength } : {}),
        ...(body.passwordPolicy.requireUppercase !== undefined
          ? { requireUppercase: body.passwordPolicy.requireUppercase }
          : {}),
        ...(body.passwordPolicy.requireLowercase !== undefined
          ? { requireLowercase: body.passwordPolicy.requireLowercase }
          : {}),
        ...(body.passwordPolicy.requireNumber !== undefined
          ? { requireNumber: body.passwordPolicy.requireNumber }
          : {}),
        ...(body.passwordPolicy.requireSpecial !== undefined
          ? { requireSpecial: body.passwordPolicy.requireSpecial }
          : {}),
        ...(body.passwordPolicy.checkLeaked !== undefined
          ? { checkLeaked: body.passwordPolicy.checkLeaked }
          : {}),
      };
    }

    if (body.passkeys) {
      nextAuth.passkeys = {
        ...(existingAuth.passkeys ?? {}),
        ...(body.passkeys.enabled !== undefined ? { enabled: body.passkeys.enabled } : {}),
        ...(body.passkeys.rpName !== undefined
          ? { rpName: normalizeNullableStringField(body.passkeys.rpName) }
          : {}),
        ...(body.passkeys.rpID !== undefined
          ? { rpID: normalizeNullableStringField(body.passkeys.rpID) }
          : {}),
        ...(body.passkeys.origin !== undefined
          ? { origin: body.passkeys.origin.map((entry) => assertValidPasskeyOrigin(entry, release)) }
          : {}),
      };
    }

    const basePasskeys = currentConfig.auth?.passkeys;
    const effectivePasskeysEnabled = nextAuth.passkeys?.enabled ?? Boolean(basePasskeys?.enabled);
    if (effectivePasskeysEnabled) {
      const rpName = (nextAuth.passkeys?.rpName !== undefined ? nextAuth.passkeys.rpName : basePasskeys?.rpName) ?? '';
      const rpID = (nextAuth.passkeys?.rpID !== undefined ? nextAuth.passkeys.rpID : basePasskeys?.rpID) ?? '';
      const origins = nextAuth.passkeys?.origin
        ?? (Array.isArray(basePasskeys?.origin) ? basePasskeys.origin : basePasskeys?.origin ? [basePasskeys.origin] : []);
      if (!rpName.trim() || !rpID.trim() || origins.length === 0) {
        throw new FlareBaseError(
          400,
          'Passkeys require RP Name, RP ID, and at least one allowed origin.',
          undefined,
          'validation-failed',
        );
      }
      if (release) {
        for (const origin of origins) {
          assertValidPasskeyOrigin(origin, true);
        }
      }
    }

    const nextOAuth: RuntimeOAuthSettingsData = {
      ...(existingOAuth.oauth ? { oauth: { ...existingOAuth.oauth } } : {}),
      ...(existingOAuth.oidc ? { oidc: { ...existingOAuth.oidc } } : {}),
      ...(existingOAuth.miniPrograms ? { miniPrograms: { ...existingOAuth.miniPrograms } } : {}),
    };

    let oauthTouched = false;

    if (body.oauth) {
      const oauthMap = { ...(nextOAuth.oauth ?? {}) };
      for (const [provider, creds] of Object.entries(body.oauth)) {
        if (!(BUILTIN_OAUTH_PROVIDERS as readonly string[]).includes(provider)) {
          throw new FlareBaseError(400, `Unknown OAuth provider '${provider}'.`, undefined, 'validation-failed');
        }
        const existingEffective = currentConfig.auth?.oauth?.[provider] as
          | { clientId?: string; clientSecret?: string }
          | undefined;
        const prevEntry = oauthMap[provider] ?? {
          ...(existingEffective?.clientId ? { clientId: existingEffective.clientId } : {}),
          ...(existingEffective?.clientSecret ? { clientSecret: existingEffective.clientSecret } : {}),
        };
        const nextEntry: { clientId?: string | null; clientSecret?: string | null } = { ...prevEntry };
        if (creds.clientId !== undefined) {
          nextEntry.clientId = normalizeNullableStringField(creds.clientId) ?? null;
        }
        if (creds.clientSecret !== undefined) {
          nextEntry.clientSecret = normalizeNullableStringField(creds.clientSecret) ?? null;
        }
        oauthMap[provider] = nextEntry;
      }
      nextOAuth.oauth = oauthMap;
      oauthTouched = true;
    }

    if (body.miniPrograms?.wechat) {
      const wc = body.miniPrograms.wechat;
      const prevWeChat = existingAuth.miniPrograms?.wechat ?? {};
      const nextPublicWeChat: { enabled?: boolean; appId?: string | null } = { ...prevWeChat };
      if (wc.enabled !== undefined) nextPublicWeChat.enabled = wc.enabled;
      if (wc.appId !== undefined) nextPublicWeChat.appId = normalizeNullableStringField(wc.appId) ?? null;
      nextAuth.miniPrograms = {
        ...(existingAuth.miniPrograms ?? {}),
        wechat: nextPublicWeChat,
      };

      if (wc.appSecret !== undefined) {
        nextOAuth.miniPrograms = {
          ...(nextOAuth.miniPrograms ?? {}),
          wechat: {
            ...(nextOAuth.miniPrograms?.wechat ?? {}),
            appSecret: normalizeNullableStringField(wc.appSecret) ?? null,
          },
        };
        oauthTouched = true;
      }
    }

    // Validate enabled OAuth providers against resulting credentials
    const resultingProviders = nextAuth.allowedOAuthProviders ?? currentConfig.auth?.allowedOAuthProviders ?? [];
    for (const provider of resultingProviders) {
      if (provider.startsWith('oidc:')) {
        const oidcSlug = provider.slice(5);
        const oidcEntry = nextOAuth.oidc?.[oidcSlug] ?? currentConfig.auth?.oauth?.oidc?.[oidcSlug];
        if (!oidcEntry?.clientId || !oidcEntry?.clientSecret || !oidcEntry?.issuer) {
          throw new FlareBaseError(
            400,
            `OIDC provider '${provider}' requires clientId, clientSecret, and issuer.`,
            undefined,
            'validation-failed',
          );
        }
        continue;
      }
      const baseCreds = currentConfig.auth?.oauth?.[provider] as
        | { clientId?: string; clientSecret?: string }
        | undefined;
      const runtimeCreds = nextOAuth.oauth?.[provider];
      const effectiveClientId = runtimeCreds && Object.hasOwn(runtimeCreds, 'clientId')
        ? runtimeCreds.clientId
        : baseCreds?.clientId;
      const effectiveClientSecret = runtimeCreds && Object.hasOwn(runtimeCreds, 'clientSecret')
        ? runtimeCreds.clientSecret
        : baseCreds?.clientSecret;
      if (!effectiveClientId?.trim() || !effectiveClientSecret?.trim()) {
        throw new FlareBaseError(
          400,
          `OAuth provider '${provider}' requires both Client ID and Client Secret when enabled.`,
          undefined,
          'validation-failed',
        );
      }
    }

    // Validate enabled WeChat Mini Program against resulting credentials
    const baseWeChat = currentConfig.auth?.miniPrograms?.wechat;
    const effectiveWeChatEnabled = nextAuth.miniPrograms?.wechat?.enabled ?? Boolean(baseWeChat?.enabled);
    if (effectiveWeChatEnabled) {
      const effectiveWeChatAppId = nextAuth.miniPrograms?.wechat && Object.hasOwn(nextAuth.miniPrograms.wechat, 'appId')
        ? nextAuth.miniPrograms.wechat.appId
        : baseWeChat?.appId;
      const effectiveWeChatSecret = nextOAuth.miniPrograms?.wechat && Object.hasOwn(nextOAuth.miniPrograms.wechat, 'appSecret')
        ? nextOAuth.miniPrograms.wechat.appSecret
        : baseWeChat?.appSecret;
      if (!effectiveWeChatAppId?.trim() || !effectiveWeChatSecret?.trim()) {
        throw new FlareBaseError(
          400,
          'WeChat Mini Program requires both AppID and AppSecret when enabled.',
          undefined,
          'validation-failed',
        );
      }
    }

    await saveRuntimeSetting(c.env, 'auth', nextAuth, false);
    if (oauthTouched || snapshot?.authOAuth !== undefined) {
      await saveRuntimeSetting(c.env, 'auth.oauth', nextOAuth, true);
    }

    return c.json(buildAuthSettingsResponse(c.env));
  });

  // DELETE /admin/api/data/auth/settings — reset runtime auth settings to config defaults
  const adminResetAuthSettings = createRoute({
    operationId: 'adminResetAuthSettings',
    method: 'delete',
    path: '/auth/settings',
    tags: ['admin'],
    summary: 'Reset runtime auth settings to config defaults',
    responses: {
      200: { description: 'Reset auth settings', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminResetAuthSettings, async (c) => {
    await deleteRuntimeSettings(c.env, ['auth', 'auth.oauth']);
    return c.json({ ok: true, settings: buildAuthSettingsResponse(c.env) });
  });
}
