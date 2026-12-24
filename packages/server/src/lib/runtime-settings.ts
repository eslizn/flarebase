/**
 * Encrypted D1 runtime settings store and isolate-scoped hydration/merge layer.
 *
 * Layer A (runtime settings): Auth options, OAuth credentials, WeChat Mini Program
 * credentials, email templates, email provider, push FCM, SMS, and CAPTCHA settings
 * are stored in `_runtime_settings` in the primary D1 database and take precedence
 * over static defaults from `flarebase.config.ts`.
 *
 * Layer B (code-first config): `release`, `cors`, `serviceKeys`, `database`,
 * `storage`, `rateLimiting`, `actors`, `kv`, `vectorize`, `plugins`, and `admin`
 * are NEVER overridden by runtime settings.
 *
 * Cloudflare Workers D1 I/O invariant: NEVER cache in-flight Promises across
 * requests. Only completed snapshots are cached in `WeakMap<object, CacheEntry>`
 * keyed by the `env.DB` binding object.
 */
import type { Context, Next } from 'hono';
import {
  FlareBaseError,
  type FlareBaseConfig,
} from '@flarebase/shared';

type LocalizedString = string | Record<string, string>;

export const RUNTIME_SETTING_KEYS = [
  'auth',
  'auth.oauth',
  'email.templates',
  'email.provider',
  'push',
  'sms',
  'captcha',
] as const;

export type RuntimeSettingKey = (typeof RUNTIME_SETTING_KEYS)[number];

export interface RuntimeAuthSettingsData {
  emailAuth?: boolean;
  anonymousAuth?: boolean;
  phoneAuth?: boolean;
  allowedOAuthProviders?: string[];
  allowedRedirectUrls?: string[];
  session?: {
    accessTokenTTL?: string | null;
    refreshTokenTTL?: string | null;
    maxActiveSessions?: number | null;
    cookie?: {
      enabled?: boolean;
      name?: string | null;
      sameSite?: 'strict' | 'lax' | 'none';
    };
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
  mfa?: {
    totp?: boolean;
  };
  passwordPolicy?: {
    minLength?: number | null;
    requireUppercase?: boolean;
    requireLowercase?: boolean;
    requireNumber?: boolean;
    requireSpecial?: boolean;
    checkLeaked?: boolean;
  };
  miniPrograms?: {
    wechat?: {
      enabled?: boolean;
      appId?: string | null;
    };
  };
}

export interface RuntimeOAuthSettingsData {
  oauth?: Record<string, { clientId?: string | null; clientSecret?: string | null }>;
  oidc?: Record<string, {
    clientId?: string | null;
    clientSecret?: string | null;
    issuer?: string | null;
    scopes?: string[];
  }>;
  miniPrograms?: {
    wechat?: {
      appSecret?: string | null;
    };
  };
}

export interface RuntimeEmailTemplatesSettingsData {
  appName?: string | null;
  defaultLocale?: string | null;
  verifyUrl?: string | null;
  resetUrl?: string | null;
  magicLinkUrl?: string | null;
  emailChangeUrl?: string | null;
  subjects?: Record<string, LocalizedString | null>;
  templates?: Record<string, LocalizedString | null>;
}

export interface RuntimeEmailProviderSettingsData {
  provider?: 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'cloudflare' | null;
  from?: string | null;
  apiKey?: string | null;
  domain?: string | null;
  region?: string | null;
  accountId?: string | null;
  binding?: string | null;
  appName?: string | null;
}

export interface RuntimePushSettingsData {
  fcm?: {
    projectId?: string | null;
    serviceAccount?: string | null;
  };
}

export interface RuntimeSmsSettingsData {
  provider?: 'twilio' | 'messagebird' | 'vonage' | null;
  from?: string | null;
  accountSid?: string | null;
  authToken?: string | null;
  apiKey?: string | null;
  apiSecret?: string | null;
}

export interface RuntimeCaptchaSettingsData {
  enabled?: boolean;
  siteKey?: string | null;
  secretKey?: string | null;
  hostnames?: string[];
  siteverifyTimeout?: number | null;
}

export interface RuntimeSettingsSnapshot {
  auth?: RuntimeAuthSettingsData;
  authOAuth?: RuntimeOAuthSettingsData;
  emailTemplates?: RuntimeEmailTemplatesSettingsData;
  emailProvider?: RuntimeEmailProviderSettingsData;
  push?: RuntimePushSettingsData;
  sms?: RuntimeSmsSettingsData;
  captcha?: RuntimeCaptchaSettingsData;
  updatedAtByKey: Partial<Record<RuntimeSettingKey, string>>;
  unreadableKeys?: RuntimeSettingKey[];
}

interface D1StatementLike {
  bind(...params: unknown[]): D1StatementLike;
  all(): Promise<{ results?: unknown[] }>;
  run(): Promise<unknown>;
}

interface D1BindingLike {
  prepare(sql: string): D1StatementLike;
}

interface CacheEntry {
  snapshot: RuntimeSettingsSnapshot;
  loadedAt: number;
  mergedByBase: WeakMap<FlareBaseConfig, FlareBaseConfig>;
}

const SETTINGS_CACHE_TTL_MS = 5_000;
const ENVELOPE_PREFIX = 'v1:';
const HKDF_SALT = new TextEncoder().encode('flarebase:runtime-settings:v1');

const RUNTIME_SETTINGS_DDL = `CREATE TABLE IF NOT EXISTS _runtime_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 0,
  updatedAt TEXT NOT NULL
)`;

let cacheByDb = new WeakMap<object, CacheEntry>();
let ensuredTablesByDb = new WeakSet<object>();

function isD1Binding(candidate: unknown): candidate is D1BindingLike & object {
  return Boolean(
    candidate
    && typeof candidate === 'object'
    && typeof (candidate as { prepare?: unknown }).prepare === 'function',
  );
}

function emptySnapshot(): RuntimeSettingsSnapshot {
  return { updatedAtByKey: {} };
}

function snapshotHasData(snapshot: RuntimeSettingsSnapshot): boolean {
  return Boolean(
    snapshot.auth
    || snapshot.authOAuth
    || snapshot.emailTemplates
    || snapshot.emailProvider
    || snapshot.push
    || snapshot.sms
    || snapshot.captcha,
  );
}

function isNoSuchTableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /no such table/i.test(message);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const mod = padded.length % 4;
  const normalized = mod === 0 ? padded : `${padded}${'='.repeat(4 - mod)}`;
  const binary = atob(normalized);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveSettingKey(secret: string, settingKey: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: new TextEncoder().encode(settingKey),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSettingPayload(
  plaintext: string,
  secret: string,
  settingKey: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cryptoKey = await deriveSettingKey(secret, settingKey);
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(settingKey),
    },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  return `${ENVELOPE_PREFIX}${toBase64Url(iv)}:${toBase64Url(new Uint8Array(ciphertext))}`;
}

async function decryptSettingPayloadWithMeta(
  envelope: string,
  secret: string,
  settingKey: string,
  oldSecret?: string,
): Promise<{ plaintext: string; usedOldSecret: boolean }> {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) {
    throw new Error('Unsupported encrypted setting envelope version.');
  }
  const rest = envelope.slice(ENVELOPE_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Malformed encrypted setting envelope.');
  }
  const iv = fromBase64Url(parts[0]);
  const ciphertext = fromBase64Url(parts[1]);
  const aad = new TextEncoder().encode(settingKey);

  const candidates: Array<{ value: string; isOld: boolean }> = [];
  if (secret) candidates.push({ value: secret, isOld: false });
  if (oldSecret && oldSecret !== secret) candidates.push({ value: oldSecret, isOld: true });

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const cryptoKey = await deriveSettingKey(candidate.value, settingKey);
      const plaintextBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad },
        cryptoKey,
        ciphertext,
      );
      return {
        plaintext: new TextDecoder().decode(plaintextBuf),
        usedOldSecret: candidate.isOld,
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Failed to decrypt setting payload.');
}

export async function decryptSettingPayload(
  envelope: string,
  secret: string,
  settingKey: string,
  oldSecret?: string,
): Promise<string> {
  const { plaintext } = await decryptSettingPayloadWithMeta(envelope, secret, settingKey, oldSecret);
  return plaintext;
}

interface RawSettingRow {
  key?: unknown;
  value?: unknown;
  encrypted?: unknown;
  updatedAt?: unknown;
}

function assignSnapshotKey(
  snapshot: RuntimeSettingsSnapshot,
  key: RuntimeSettingKey,
  parsed: unknown,
  updatedAt: string,
): void {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  snapshot.updatedAtByKey[key] = updatedAt;
  switch (key) {
    case 'auth':
      snapshot.auth = parsed as RuntimeAuthSettingsData;
      break;
    case 'auth.oauth':
      snapshot.authOAuth = parsed as RuntimeOAuthSettingsData;
      break;
    case 'email.templates':
      snapshot.emailTemplates = parsed as RuntimeEmailTemplatesSettingsData;
      break;
    case 'email.provider':
      snapshot.emailProvider = parsed as RuntimeEmailProviderSettingsData;
      break;
    case 'push':
      snapshot.push = parsed as RuntimePushSettingsData;
      break;
    case 'sms':
      snapshot.sms = parsed as RuntimeSmsSettingsData;
      break;
    case 'captcha':
      snapshot.captcha = parsed as RuntimeCaptchaSettingsData;
      break;
  }
}

export async function hydrateRuntimeSettings(
  env: unknown,
  options?: { force?: boolean },
): Promise<RuntimeSettingsSnapshot> {
  if (!env || typeof env !== 'object') return emptySnapshot();
  const envRecord = env as Record<string, unknown>;
  const db = envRecord.DB;
  if (!isD1Binding(db)) return emptySnapshot();

  const existing = cacheByDb.get(db);
  const now = Date.now();
  if (!options?.force && existing && now - existing.loadedAt < SETTINGS_CACHE_TTL_MS) {
    return existing.snapshot;
  }

  const snapshot = emptySnapshot();
  let rows: RawSettingRow[];
  try {
    const result = await db.prepare(
      'SELECT key, value, encrypted, updatedAt FROM _runtime_settings',
    ).all();
    rows = Array.isArray(result.results) ? (result.results as RawSettingRow[]) : [];
    ensuredTablesByDb.add(db);
  } catch (err) {
    if (isNoSuchTableError(err)) {
      cacheByDb.set(db, {
        snapshot,
        loadedAt: now,
        mergedByBase: new WeakMap(),
      });
      return snapshot;
    }
    throw err;
  }

  const secret = typeof envRecord.JWT_ADMIN_SECRET === 'string' ? envRecord.JWT_ADMIN_SECRET : '';
  const oldSecret = typeof envRecord.JWT_ADMIN_SECRET_OLD === 'string'
    ? envRecord.JWT_ADMIN_SECRET_OLD
    : undefined;

  for (const row of rows) {
    if (typeof row.key !== 'string' || typeof row.value !== 'string') continue;
    if (!(RUNTIME_SETTING_KEYS as readonly string[]).includes(row.key)) continue;
    const key = row.key as RuntimeSettingKey;
    const isEncrypted = Number(row.encrypted) === 1;
    const updatedAt = typeof row.updatedAt === 'string' ? row.updatedAt : '';

    try {
      let jsonStr = row.value;
      if (isEncrypted) {
        if (!secret) {
          console.warn(`[FlareBase] Cannot decrypt runtime setting '${key}': JWT_ADMIN_SECRET is missing.`);
          (snapshot.unreadableKeys ??= []).push(key);
          continue;
        }
        const decrypted = await decryptSettingPayloadWithMeta(row.value, secret, key, oldSecret);
        jsonStr = decrypted.plaintext;
        if (decrypted.usedOldSecret) {
          try {
            const reEncrypted = await encryptSettingPayload(jsonStr, secret, key);
            await db.prepare(
              'UPDATE _runtime_settings SET value = ?, encrypted = 1 WHERE key = ?',
            ).bind(reEncrypted, key).run();
          } catch {
            console.warn(`[FlareBase] Failed to lazily re-encrypt runtime setting '${key}'.`);
          }
        }
      }
      const parsed: unknown = JSON.parse(jsonStr);
      assignSnapshotKey(snapshot, key, parsed, updatedAt);
    } catch {
      console.warn(`[FlareBase] Skipping unreadable runtime setting '${key}'.`);
      (snapshot.unreadableKeys ??= []).push(key);
    }
  }

  cacheByDb.set(db, {
    snapshot,
    loadedAt: now,
    mergedByBase: new WeakMap(),
  });
  return snapshot;
}

export async function ensureRuntimeSettingsTable(db: unknown): Promise<void> {
  if (!isD1Binding(db)) {
    throw new FlareBaseError(500, 'DB binding is not available.', undefined, 'internal-error');
  }
  if (ensuredTablesByDb.has(db)) return;
  await db.prepare(RUNTIME_SETTINGS_DDL).run();
  ensuredTablesByDb.add(db);
}

export async function saveRuntimeSetting(
  env: unknown,
  key: RuntimeSettingKey,
  value: unknown,
  encrypted: boolean,
): Promise<RuntimeSettingsSnapshot> {
  if (!env || typeof env !== 'object') {
    throw new FlareBaseError(500, 'Runtime environment is unavailable.', undefined, 'internal-error');
  }
  const envRecord = env as Record<string, unknown>;
  const db = envRecord.DB;
  if (!isD1Binding(db)) {
    throw new FlareBaseError(500, 'DB binding is not available.', undefined, 'internal-error');
  }

  const secret = typeof envRecord.JWT_ADMIN_SECRET === 'string' ? envRecord.JWT_ADMIN_SECRET : '';
  if (encrypted && !secret) {
    throw new FlareBaseError(
      500,
      'JWT_ADMIN_SECRET is required to store encrypted runtime settings.',
      undefined,
      'internal-error',
    );
  }

  await ensureRuntimeSettingsTable(db);
  const serialized = JSON.stringify(value ?? {});
  const storedValue = encrypted
    ? await encryptSettingPayload(serialized, secret, key)
    : serialized;
  const now = new Date().toISOString();

  await db.prepare(
    `INSERT INTO _runtime_settings (key, value, encrypted, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       encrypted = excluded.encrypted,
       updatedAt = excluded.updatedAt`,
  ).bind(key, storedValue, encrypted ? 1 : 0, now).run();

  return hydrateRuntimeSettings(env, { force: true });
}

export async function deleteRuntimeSettings(
  env: unknown,
  keys: readonly RuntimeSettingKey[],
): Promise<RuntimeSettingsSnapshot> {
  if (!env || typeof env !== 'object') return emptySnapshot();
  const db = (env as Record<string, unknown>).DB;
  if (!isD1Binding(db)) return emptySnapshot();
  if (keys.length === 0) return hydrateRuntimeSettings(env, { force: true });

  const placeholders = keys.map(() => '?').join(', ');
  try {
    await db.prepare(`DELETE FROM _runtime_settings WHERE key IN (${placeholders})`)
      .bind(...keys)
      .run();
  } catch (err) {
    if (!isNoSuchTableError(err)) throw err;
  }

  return hydrateRuntimeSettings(env, { force: true });
}

export function getCachedRuntimeSettings(env: unknown): RuntimeSettingsSnapshot | null {
  if (!env || typeof env !== 'object') return null;
  const db = (env as Record<string, unknown>).DB;
  if (!isD1Binding(db)) return null;
  return cacheByDb.get(db)?.snapshot ?? null;
}

export function getMergedRuntimeConfig(
  baseConfig: FlareBaseConfig,
  env: unknown,
): FlareBaseConfig {
  if (!env || typeof env !== 'object') return baseConfig;
  const db = (env as Record<string, unknown>).DB;
  if (!isD1Binding(db)) return baseConfig;

  const entry = cacheByDb.get(db);
  if (!entry || !snapshotHasData(entry.snapshot)) return baseConfig;

  const cachedMerged = entry.mergedByBase.get(baseConfig);
  if (cachedMerged) return cachedMerged;

  const merged = mergeRuntimeSettings(baseConfig, entry.snapshot);
  entry.mergedByBase.set(baseConfig, merged);
  return merged;
}

function applyOptionalNullableString<T extends Record<string, unknown>>(
  target: T,
  field: keyof T,
  overrideValue: string | null | undefined,
): void {
  if (overrideValue === undefined) return;
  if (overrideValue === null || overrideValue === '') {
    delete target[field];
  } else {
    target[field] = overrideValue as T[keyof T];
  }
}

function applyOptionalNullableNumber<T extends Record<string, unknown>>(
  target: T,
  field: keyof T,
  overrideValue: number | null | undefined,
): void {
  if (overrideValue === undefined) return;
  if (overrideValue === null) {
    delete target[field];
  } else {
    target[field] = overrideValue as T[keyof T];
  }
}

export function mergeRuntimeSettings(
  baseConfig: FlareBaseConfig,
  snapshot: RuntimeSettingsSnapshot,
): FlareBaseConfig {
  if (!snapshotHasData(snapshot)) return baseConfig;

  const merged: FlareBaseConfig = { ...baseConfig };

  // ── Auth + OAuth + MiniPrograms ──
  if (snapshot.auth || snapshot.authOAuth) {
    const baseAuth = baseConfig.auth ?? {};
    const rtAuth = snapshot.auth;
    const rtOAuth = snapshot.authOAuth;

    const nextAuth: NonNullable<FlareBaseConfig['auth']> = { ...baseAuth };

    if (rtAuth) {
      if (rtAuth.emailAuth !== undefined) nextAuth.emailAuth = rtAuth.emailAuth;
      if (rtAuth.anonymousAuth !== undefined) nextAuth.anonymousAuth = rtAuth.anonymousAuth;
      if (rtAuth.phoneAuth !== undefined) nextAuth.phoneAuth = rtAuth.phoneAuth;
      if (rtAuth.allowedOAuthProviders !== undefined) {
        nextAuth.allowedOAuthProviders = [...rtAuth.allowedOAuthProviders];
      }
      if (rtAuth.allowedRedirectUrls !== undefined) {
        nextAuth.allowedRedirectUrls = [...rtAuth.allowedRedirectUrls];
      }
      if (rtAuth.session) {
        const nextSession = { ...(baseAuth.session ?? {}) };
        applyOptionalNullableString(nextSession, 'accessTokenTTL', rtAuth.session.accessTokenTTL);
        applyOptionalNullableString(nextSession, 'refreshTokenTTL', rtAuth.session.refreshTokenTTL);
        applyOptionalNullableNumber(nextSession, 'maxActiveSessions', rtAuth.session.maxActiveSessions);
        if (rtAuth.session.cookie) {
          const nextCookie: Record<string, unknown> = {
            ...(baseAuth.session?.cookie ?? { enabled: false }),
          };
          if (rtAuth.session.cookie.enabled !== undefined) {
            nextCookie.enabled = rtAuth.session.cookie.enabled;
          }
          applyOptionalNullableString(nextCookie, 'name', rtAuth.session.cookie.name);
          if (rtAuth.session.cookie.sameSite !== undefined) {
            nextCookie.sameSite = rtAuth.session.cookie.sameSite;
          }
          nextSession.cookie = nextCookie as unknown as NonNullable<NonNullable<FlareBaseConfig['auth']>['session']>['cookie'];
        }
        nextAuth.session = nextSession;
      }
      if (rtAuth.magicLink) {
        const nextMagicLink = { ...(baseAuth.magicLink ?? {}) };
        if (rtAuth.magicLink.enabled !== undefined) nextMagicLink.enabled = rtAuth.magicLink.enabled;
        if (rtAuth.magicLink.autoCreate !== undefined) nextMagicLink.autoCreate = rtAuth.magicLink.autoCreate;
        applyOptionalNullableString(nextMagicLink, 'tokenTTL', rtAuth.magicLink.tokenTTL);
        nextAuth.magicLink = nextMagicLink;
      }
      if (rtAuth.emailOtp) {
        nextAuth.emailOtp = {
          ...(baseAuth.emailOtp ?? {}),
          ...(rtAuth.emailOtp.enabled !== undefined ? { enabled: rtAuth.emailOtp.enabled } : {}),
          ...(rtAuth.emailOtp.autoCreate !== undefined ? { autoCreate: rtAuth.emailOtp.autoCreate } : {}),
        };
      }
      if (rtAuth.passkeys) {
        const nextPasskeys = {
          ...(baseAuth.passkeys ?? { rpName: '', rpID: '', origin: [] }),
        };
        if (rtAuth.passkeys.enabled !== undefined) nextPasskeys.enabled = rtAuth.passkeys.enabled;
        if (rtAuth.passkeys.rpName !== undefined) nextPasskeys.rpName = rtAuth.passkeys.rpName ?? '';
        if (rtAuth.passkeys.rpID !== undefined) nextPasskeys.rpID = rtAuth.passkeys.rpID ?? '';
        if (rtAuth.passkeys.origin !== undefined) nextPasskeys.origin = [...rtAuth.passkeys.origin];
        nextAuth.passkeys = nextPasskeys;
      }
      if (rtAuth.mfa) {
        nextAuth.mfa = {
          ...(baseAuth.mfa ?? {}),
          ...(rtAuth.mfa.totp !== undefined ? { totp: rtAuth.mfa.totp } : {}),
        };
      }
      if (rtAuth.passwordPolicy) {
        const nextPolicy = { ...(baseAuth.passwordPolicy ?? {}) };
        applyOptionalNullableNumber(nextPolicy, 'minLength', rtAuth.passwordPolicy.minLength);
        if (rtAuth.passwordPolicy.requireUppercase !== undefined) {
          nextPolicy.requireUppercase = rtAuth.passwordPolicy.requireUppercase;
        }
        if (rtAuth.passwordPolicy.requireLowercase !== undefined) {
          nextPolicy.requireLowercase = rtAuth.passwordPolicy.requireLowercase;
        }
        if (rtAuth.passwordPolicy.requireNumber !== undefined) {
          nextPolicy.requireNumber = rtAuth.passwordPolicy.requireNumber;
        }
        if (rtAuth.passwordPolicy.requireSpecial !== undefined) {
          nextPolicy.requireSpecial = rtAuth.passwordPolicy.requireSpecial;
        }
        if (rtAuth.passwordPolicy.checkLeaked !== undefined) {
          nextPolicy.checkLeaked = rtAuth.passwordPolicy.checkLeaked;
        }
        nextAuth.passwordPolicy = nextPolicy;
      }
    }

    if (rtOAuth?.oauth || rtOAuth?.oidc) {
      const nextOAuth = { ...(baseAuth.oauth ?? {}) };
      if (rtOAuth.oauth) {
        for (const [provider, creds] of Object.entries(rtOAuth.oauth)) {
          if (!creds || provider === 'oidc') continue;
          const existing = (nextOAuth[provider] as { clientId?: string; clientSecret?: string } | undefined) ?? {};
          const mergedProvider: Record<string, unknown> = { ...existing };
          applyOptionalNullableString(mergedProvider, 'clientId', creds.clientId);
          applyOptionalNullableString(mergedProvider, 'clientSecret', creds.clientSecret);
          if (mergedProvider.clientId || mergedProvider.clientSecret) {
            nextOAuth[provider] = mergedProvider as unknown as { clientId: string; clientSecret: string };
          } else {
            delete nextOAuth[provider];
          }
        }
      }
      if (rtOAuth.oidc) {
        const nextOidc = { ...(nextOAuth.oidc ?? {}) };
        for (const [slug, creds] of Object.entries(rtOAuth.oidc)) {
          if (!creds) continue;
          const existing = nextOidc[slug] ?? { clientId: '', clientSecret: '', issuer: '' };
          const mergedOidc: Record<string, unknown> = { ...existing };
          applyOptionalNullableString(mergedOidc, 'clientId', creds.clientId);
          applyOptionalNullableString(mergedOidc, 'clientSecret', creds.clientSecret);
          applyOptionalNullableString(mergedOidc, 'issuer', creds.issuer);
          if (creds.scopes !== undefined) mergedOidc.scopes = [...creds.scopes];
          if (mergedOidc.clientId || mergedOidc.clientSecret || mergedOidc.issuer) {
            nextOidc[slug] = mergedOidc as unknown as NonNullable<NonNullable<typeof nextOAuth.oidc>[string]>;
          } else {
            delete nextOidc[slug];
          }
        }
        nextOAuth.oidc = nextOidc;
      }
      nextAuth.oauth = nextOAuth;
    }

    if (rtAuth?.miniPrograms?.wechat || rtOAuth?.miniPrograms?.wechat) {
      const baseWeChat = baseAuth.miniPrograms?.wechat ?? {};
      const nextWeChat: Record<string, unknown> = { ...baseWeChat };
      const rtPublicWeChat = rtAuth?.miniPrograms?.wechat;
      const rtSecretWeChat = rtOAuth?.miniPrograms?.wechat;
      if (rtPublicWeChat?.enabled !== undefined) nextWeChat.enabled = rtPublicWeChat.enabled;
      applyOptionalNullableString(nextWeChat, 'appId', rtPublicWeChat?.appId);
      applyOptionalNullableString(nextWeChat, 'appSecret', rtSecretWeChat?.appSecret);
      nextAuth.miniPrograms = {
        ...(baseAuth.miniPrograms ?? {}),
        wechat: nextWeChat,
      };
    }

    merged.auth = nextAuth;
  }

  // ── Email (provider + templates) ──
  if (snapshot.emailProvider || snapshot.emailTemplates) {
    const baseEmail = (baseConfig.email ?? {}) as Record<string, unknown>;
    const nextEmail: Record<string, unknown> = { ...baseEmail };
    const rtProv = snapshot.emailProvider;
    const rtTpl = snapshot.emailTemplates;

    if (rtProv) {
      applyOptionalNullableString(nextEmail, 'provider', rtProv.provider);
      applyOptionalNullableString(nextEmail, 'from', rtProv.from);
      applyOptionalNullableString(nextEmail, 'apiKey', rtProv.apiKey);
      applyOptionalNullableString(nextEmail, 'domain', rtProv.domain);
      applyOptionalNullableString(nextEmail, 'region', rtProv.region);
      applyOptionalNullableString(nextEmail, 'accountId', rtProv.accountId);
      applyOptionalNullableString(nextEmail, 'binding', rtProv.binding);
      applyOptionalNullableString(nextEmail, 'appName', rtProv.appName);
    }

    if (rtTpl) {
      applyOptionalNullableString(nextEmail, 'appName', rtTpl.appName);
      applyOptionalNullableString(nextEmail, 'defaultLocale', rtTpl.defaultLocale);
      applyOptionalNullableString(nextEmail, 'verifyUrl', rtTpl.verifyUrl);
      applyOptionalNullableString(nextEmail, 'resetUrl', rtTpl.resetUrl);
      applyOptionalNullableString(nextEmail, 'magicLinkUrl', rtTpl.magicLinkUrl);
      applyOptionalNullableString(nextEmail, 'emailChangeUrl', rtTpl.emailChangeUrl);

      if (rtTpl.subjects) {
        const nextSubjects = { ...((baseEmail.subjects as Record<string, unknown> | undefined) ?? {}) };
        for (const [k, v] of Object.entries(rtTpl.subjects)) {
          if (v === null) delete nextSubjects[k];
          else if (v !== undefined) nextSubjects[k] = v;
        }
        nextEmail.subjects = nextSubjects;
      }
      if (rtTpl.templates) {
        const nextTemplates = { ...((baseEmail.templates as Record<string, unknown> | undefined) ?? {}) };
        for (const [k, v] of Object.entries(rtTpl.templates)) {
          if (v === null) delete nextTemplates[k];
          else if (v !== undefined) nextTemplates[k] = v;
        }
        nextEmail.templates = nextTemplates;
      }
    }

    merged.email = nextEmail as unknown as FlareBaseConfig['email'];
  }

  // ── Push ──
  if (snapshot.push?.fcm) {
    const basePush = baseConfig.push ?? {};
    const baseFcm = basePush.fcm;
    const nextFcm: Record<string, unknown> = { ...(baseFcm ?? {}) };
    applyOptionalNullableString(nextFcm, 'projectId', snapshot.push.fcm.projectId);
    applyOptionalNullableString(nextFcm, 'serviceAccount', snapshot.push.fcm.serviceAccount);
    merged.push = {
      ...basePush,
      fcm: nextFcm as unknown as NonNullable<NonNullable<FlareBaseConfig['push']>['fcm']>,
    };
  }

  // ── SMS ──
  if (snapshot.sms) {
    const baseSms = (baseConfig.sms ?? {}) as Record<string, unknown>;
    const nextSms: Record<string, unknown> = { ...baseSms };
    applyOptionalNullableString(nextSms, 'provider', snapshot.sms.provider);
    applyOptionalNullableString(nextSms, 'from', snapshot.sms.from);
    applyOptionalNullableString(nextSms, 'accountSid', snapshot.sms.accountSid);
    applyOptionalNullableString(nextSms, 'authToken', snapshot.sms.authToken);
    applyOptionalNullableString(nextSms, 'apiKey', snapshot.sms.apiKey);
    applyOptionalNullableString(nextSms, 'apiSecret', snapshot.sms.apiSecret);
    merged.sms = nextSms as unknown as FlareBaseConfig['sms'];
  }

  // ── Captcha ──
  // Keep secretKey out of merged.captcha so release-mode static-config guards remain intact;
  // resolveCaptchaConfig reads snapshot.captcha?.secretKey directly.
  if (snapshot.captcha) {
    const rtCaptcha = snapshot.captcha;
    if (rtCaptcha.enabled === false) {
      merged.captcha = false;
    } else if (rtCaptcha.enabled === true || baseConfig.captcha) {
      const baseCaptchaObj = typeof baseConfig.captcha === 'object' && baseConfig.captcha !== null
        ? baseConfig.captcha
        : undefined;
      const hasFieldOverride = Boolean(
        rtCaptcha.siteKey !== undefined
        || rtCaptcha.hostnames !== undefined
        || rtCaptcha.siteverifyTimeout !== undefined,
      );
      if (baseConfig.captcha === true && !hasFieldOverride && rtCaptcha.enabled !== true) {
        merged.captcha = true;
      } else {
        const nextCaptcha: Record<string, unknown> = { ...(baseCaptchaObj ?? {}) };
        applyOptionalNullableString(nextCaptcha, 'siteKey', rtCaptcha.siteKey);
        if (rtCaptcha.hostnames !== undefined) {
          nextCaptcha.hostnames = [...rtCaptcha.hostnames];
        }
        applyOptionalNullableNumber(nextCaptcha, 'siteverifyTimeout', rtCaptcha.siteverifyTimeout);
        merged.captcha = (
          Object.keys(nextCaptcha).length > 0
            ? nextCaptcha
            : true
        ) as FlareBaseConfig['captcha'];
      }
    }
  }

  return merged;
}

export async function runtimeSettingsMiddleware(c: Context, next: Next): Promise<void> {
  await hydrateRuntimeSettings(c.env);
  await next();
}

export function clearRuntimeSettingsCache(): void {
  cacheByDb = new WeakMap();
  ensuredTablesByDb = new WeakSet();
}
