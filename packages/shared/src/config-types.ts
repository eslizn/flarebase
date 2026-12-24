import type { AdminConfig } from "./admin-config.js";
import type { ActorDefinition, PluginInstance } from "./functions-config.js";
import type { RoomConfig } from "./room-config.js";

export const STRIPPED_FUNCTION_MARKER = '__FLAREBASE_FUNCTION__';
export const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ─── Schema Field Types ───

export type FieldType = 'string' | 'text' | 'number' | 'boolean' | 'datetime' | 'json';

export interface SchemaField {
  type: FieldType;
  required?: boolean;
  default?: unknown;
  unique?: boolean;
  min?: number;
  max?: number;
  pattern?: string;
  enum?: string[];
  primaryKey?: boolean;
  onUpdate?: 'now';
  /**
   * SQLite REFERENCES (FK) for this column. (#133 §35)
   * Object form: { table: 'users', onDelete: 'CASCADE' }
   * String short form: 'users' or 'users(id)'
   * Physical foreign keys are only supported within one SQLite database.
   * Valid physical references automatically receive a non-unique index unless
   * the field is already a primary key/unique or leads an explicit index.
   * Auth-user references (`users`, `_users`, `_users_public`) are logical-only
   * because auth data lives in DB, so neither a physical FK nor an
   * automatic reference index is emitted for them.
   */
  references?: string | FkReference;
  /** SQLite CHECK expression. e.g. check: 'score >= 0 AND score <= 100' (#133 §35) */
  check?: string;
}

export interface IndexConfig {
  fields: string[];
  unique?: boolean;
}

// ─── Foreign Key Reference (§35) ───

/**
 * Foreign key reference config for SchemaField.references. (#133 §35)
 * Business references are resolved against the primary table catalog;
 * auth-user references are not used to generate physical constraints.
 */
export interface FkReference {
  table: string;
  column?: string;
  onDelete?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION';
  onUpdate?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION';
}

export interface MigrationConfig {
  version: number;
  description: string;
  /** SQLite migration SQL on the table’s configured storage backend. */
  up: string;
}

// ─── Auth Context ───

export interface AuthContext {
  id: string;
  /** Current refresh-session identifier carried by access tokens when available. */
  sessionId?: string;
  role?: string;
  isAnonymous?: boolean;
  email?: string;
  custom?: Record<string, unknown>;
  memberships?: Array<{ id: string; role?: string }>;
  /**
   * Open-ended extension map injected by `auth.handlers.hooks.enrich` (#133 §38).
   * Allows passing arbitrary request-scoped data into rules without JWT re-issuance.
   * e.g. { workspaceRole: 'admin', orgIds: ['o1', 'o2'] }
   */
  meta?: Record<string, unknown>;
}

// ─── Hook Context (passed to table hooks) ───

export interface HookCtx {
  db: {
    get(table: string, id: string): Promise<Record<string, unknown> | null>;
    list(table: string, filter?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
    exists(table: string, filter: Record<string, unknown>): Promise<boolean>;
  };
  databaseLive: {
    broadcast(channel: string, event: string, data: unknown): Promise<void>;
  };
  push: {
    send(userId: string, payload: { title?: string; body: string }): Promise<void>;
  };
  waitUntil(promise: Promise<unknown>): void;
  /** Caller origin for this operation ('api', 'admin', or 'serviceKey'). */
  readonly source?: 'api' | 'admin' | 'serviceKey';
  /** Authenticated admin ID when source === 'admin', otherwise null/undefined. */
  readonly adminId?: string | null;
}

// ─── Table-level Rules (§3) ───
// Rules return only true | false — pure access gate, no data transformation.

export interface TableRules {
  /** Who can read (list/get/search) rows. Boolean or (auth, row) => boolean. */
  read?:
    | boolean
    | ((auth: AuthContext | null, row: Record<string, unknown>) => boolean | Promise<boolean>);
  /** Who can insert rows. Boolean or (auth) => boolean. */
  insert?: boolean | ((auth: AuthContext | null) => boolean | Promise<boolean>);
  /** Who can update rows. Boolean or (auth, row) => boolean. */
  update?:
    | boolean
    | ((auth: AuthContext | null, row: Record<string, unknown>) => boolean | Promise<boolean>);
  /** Who can delete rows. Boolean or (auth, row) => boolean. */
  delete?:
    | boolean
    | ((auth: AuthContext | null, row: Record<string, unknown>) => boolean | Promise<boolean>);
}

// ─── Table-level Hooks (§6) ───
// before*: blocking — return object to transform data, throw to reject.
// after*: non-blocking (waitUntil) — side effects, return value ignored.

export interface TableHooks {
  /** Runs before insert. Return transformed data or throw to reject. */
  beforeInsert?: (
    auth: AuthContext | null,
    data: Record<string, unknown>,
    ctx: HookCtx,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  /** Runs after insert (fire-and-forget via waitUntil). */
  afterInsert?: (data: Record<string, unknown>, ctx: HookCtx) => Promise<void> | void;
  /** Runs before update. Return transformed data or throw to reject. */
  beforeUpdate?: (
    auth: AuthContext | null,
    before: Record<string, unknown>,
    data: Record<string, unknown>,
    ctx: HookCtx,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  /** Runs after update (fire-and-forget via waitUntil). */
  afterUpdate?: (
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    ctx: HookCtx,
  ) => Promise<void> | void;
  /** Runs before delete. Throw to reject. */
  beforeDelete?: (
    auth: AuthContext | null,
    data: Record<string, unknown>,
    ctx: HookCtx,
  ) => Promise<void> | void;
  /** Runs after delete (fire-and-forget via waitUntil). */
  afterDelete?: (data: Record<string, unknown>, ctx: HookCtx) => Promise<void> | void;
  /**
   * Runs after read (GET/LIST/SEARCH), before response. Applied per-row. Blocking.
   * Return modified record to add computed fields or strip fields. Return void for no change.
   */
  onEnrich?: (
    auth: AuthContext | null,
    record: Record<string, unknown>,
    ctx: HookCtx,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
}

export type TableAccess = TableRules;

export interface TableHandlers {
  hooks?: TableHooks;
}

// ─── Table Config ───

export interface TableConfig {
  /** Table storage defaults to the primary D1 database; 'do' uses one SQLite object per table. */
  storage?: 'd1' | 'do';
  /** Schema definition. Optional — omit for schemaless CRUD (no type validation/indexes/FTS). */
  schema?: Record<string, SchemaField | false>;
  access?: TableAccess;
  handlers?: TableHandlers;
  indexes?: IndexConfig[];
  fts?: string[];
  migrations?: MigrationConfig[];
}

export interface DatabaseConfig {
  tables?: Record<string, TableConfig>;
}

// ─── Storage Config (§5) ───
// maxFileSize / allowedMimeTypes removed — use write rule function instead.

export interface WriteFileMeta {
  /** File size in bytes from form data */
  size: number;
  /** MIME type from form data */
  contentType: string;
  /** Requested file path/key */
  key: string;
}

export interface R2FileMeta {
  size: number;
  contentType: string;
  key: string;
  etag?: string;
  uploadedAt?: string;
  uploadedBy?: string;
  customMetadata?: Record<string, string>;
}

export interface StorageBucketRules {
  read?: (auth: AuthContext | null, file: R2FileMeta) => boolean;
  /** write: file = form data meta (§19) — size/contentType available before upload */
  write?: (auth: AuthContext | null, file: WriteFileMeta) => boolean;
  delete?: (auth: AuthContext | null, file: R2FileMeta) => boolean;
}

// ─── Storage Hook Context ───
// Storage runs in Worker (not DO), so no db access. Only waitUntil + push.

export interface StorageHookCtx {
  waitUntil(promise: Promise<unknown>): void;
  push: {
    send(userId: string, payload: { title?: string; body: string }): Promise<void>;
  };
}

// ─── Storage Hooks ───
// All hooks receive metadata only — NO file binary (128MB Worker memory limit).

export interface StorageHooks {
  /** Before upload. Return custom metadata to merge, or throw to reject. NO file body. */
  beforeUpload?: (
    auth: AuthContext | null,
    file: WriteFileMeta,
    ctx: StorageHookCtx,
  ) => Promise<Record<string, string> | void> | Record<string, string> | void;
  /** After upload (fire-and-forget via waitUntil). Receives final R2 metadata. */
  afterUpload?: (
    auth: AuthContext | null,
    file: R2FileMeta,
    ctx: StorageHookCtx,
  ) => Promise<void> | void;
  /** Before delete. Throw to reject. */
  beforeDelete?: (
    auth: AuthContext | null,
    file: R2FileMeta,
    ctx: StorageHookCtx,
  ) => Promise<void> | void;
  /** After delete (fire-and-forget via waitUntil). */
  afterDelete?: (
    auth: AuthContext | null,
    file: R2FileMeta,
    ctx: StorageHookCtx,
  ) => Promise<void> | void;
  /** Before download. Throw to reject. */
  beforeDownload?: (
    auth: AuthContext | null,
    file: R2FileMeta,
    ctx: StorageHookCtx,
  ) => Promise<void> | void;
}

export type StorageBucketAccess = StorageBucketRules;

export interface StorageHandlers {
  hooks?: StorageHooks;
}

export interface StorageBucketConfig {
  access?: StorageBucketAccess;
  handlers?: StorageHandlers;
  binding?: string;
}

export interface StorageConfig {
  buckets?: Record<string, StorageBucketConfig>;
}

// ─── Auth Config ───

export interface MagicLinkConfig {
  /** Enable magic link (passwordless email) authentication. Default: false */
  enabled?: boolean;
  /** Auto-create account if email is not registered. Default: true */
  autoCreate?: boolean;
  /** Token time-to-live. Default: '15m' */
  tokenTTL?: string;
}

export interface MfaConfig {
  /** Enable TOTP-based multi-factor authentication. Default: false */
  totp?: boolean;
}

export interface EmailOtpConfig {
  /** Enable email OTP (passwordless email code) authentication. Default: false */
  enabled?: boolean;
  /** Auto-create new user on first OTP request if email is not registered. Default: true */
  autoCreate?: boolean;
}

export interface PasswordPolicyConfig {
  /** Minimum password length. Default: 8 */
  minLength?: number;
  /** Require at least one uppercase letter. Default: false */
  requireUppercase?: boolean;
  /** Require at least one lowercase letter. Default: false */
  requireLowercase?: boolean;
  /** Require at least one digit. Default: false */
  requireNumber?: boolean;
  /** Require at least one special character. Default: false */
  requireSpecial?: boolean;
  /** Check password against HIBP (Have I Been Pwned) database via k-anonymity. Fail-open if API unavailable. Default: false */
  checkLeaked?: boolean;
}

export interface OAuthProviderCredentialsConfig {
  clientId: string;
  clientSecret: string;
}

export interface OidcProviderCredentialsConfig extends OAuthProviderCredentialsConfig {
  issuer: string;
  scopes?: string[];
}

export interface OAuthProvidersConfig {
  /** OIDC federation providers keyed by provider slug. */
  oidc?: Record<string, OidcProviderCredentialsConfig>;
  /** Built-in provider name → credentials. */
  [provider: string]:
    | OAuthProviderCredentialsConfig
    | Record<string, OidcProviderCredentialsConfig>
    | undefined;
}

export interface WeChatMiniProgramConfig {
  /** Enable WeChat Mini Program login (`POST /api/auth/wechat-miniprogram`). */
  enabled?: boolean;
  /** WeChat Mini Program AppID. */
  appId?: string;
  /** WeChat Mini Program AppSecret (prefer configuring via runtime encrypted settings). */
  appSecret?: string;
}

export interface AuthMiniProgramsConfig {
  wechat?: WeChatMiniProgramConfig;
}

export interface AuthConfig {
  emailAuth?: boolean;
  anonymousAuth?: boolean;
  /** Enable phone/SMS OTP authentication. Default: false */
  phoneAuth?: boolean;
  allowedOAuthProviders?: string[];
  /**
   * OAuth provider credentials.
   * - Built-in: auth.oauth.{provider}.clientId / clientSecret
   * - OIDC: auth.oauth.oidc.{name}.clientId / clientSecret / issuer
   */
  oauth?: OAuthProvidersConfig;
  /** Mini Program authentication providers (e.g. WeChat Mini Program). */
  miniPrograms?: AuthMiniProgramsConfig;
  /**
   * Client redirect URL allowlist for OAuth and email-based auth actions.
   * Release mode requires a non-empty HTTPS allowlist and fails closed when it
   * is absent. OAuth app callbacks carry short-lived one-time completion
   * tickets; email actions carry their bounded action token in the fragment.
   *
   * Supported forms:
   * - exact URL: 'https://app.example.com/auth/callback'
   * - origin-wide: 'https://app.example.com'
   * - prefix wildcard: 'https://app.example.com/auth/*'
   */
  allowedRedirectUrls?: string[];
  session?: {
    accessTokenTTL?: string;
    refreshTokenTTL?: string;
    /** Maximum number of active sessions per user. 0 or undefined = unlimited. Oldest sessions are evicted when limit is exceeded. */
    maxActiveSessions?: number;
    /**
     * Opt-in browser refresh-cookie transport. Legacy SDKs continue to receive
     * refresh tokens in JSON unless they explicitly negotiate cookie transport.
     */
    cookie?: {
      /** Enable `X-FlareBase-Auth-Transport: cookie` for browser clients. */
      enabled: boolean;
      /** Base cookie name. Secure requests add the `__Host-` prefix. */
      name?: string;
      /**
       * Previous base names to expire during a rename. These cookies are never
       * read or migrated; successful issue/clear responses only delete them.
       */
      legacyNames?: string[];
      /** Refresh cookie SameSite policy. Default: 'strict'. */
      sameSite?: 'strict' | 'lax' | 'none';
    };
  };
  anonymousRetentionDays?: number;
  /** If true, deletes user DB (user:{id}) when a user is deleted. */
  cleanupOrphanData?: boolean;
  /** Magic link (passwordless email login) configuration. */
  magicLink?: MagicLinkConfig;
  /** MFA/TOTP configuration. */
  mfa?: MfaConfig;
  /** Email OTP (passwordless email code) configuration. */
  emailOtp?: EmailOtpConfig;
  /** Password strength policy configuration. */
  passwordPolicy?: PasswordPolicyConfig;
  /** Passkeys / WebAuthn configuration. */
  passkeys?: PasskeysConfig;
  /** Preferred auth action access config. */
  access?: AuthAccess;
  /** Preferred auth handler groups. */
  handlers?: AuthHandlers;
}

export interface PasskeysConfig {
  /** Enable WebAuthn/Passkeys. Default: false */
  enabled?: boolean;
  /** Relying Party name (displayed in authenticator UI). */
  rpName: string;
  /** Relying Party ID (usually your domain, e.g. 'example.com'). */
  rpID: string;
  /** Expected origin(s) for WebAuthn requests (e.g. 'https://example.com'). */
  origin: string | string[];
}

// ─── Email Config ───

/**
 * A string value that can be either a single string (applies to all locales)
 * or a per-locale map (e.g. { en: '...', ko: '...', ja: '...' }).
 * When a per-locale map is used, locale resolution falls back: exact → base language → 'en'.
 */
export type LocalizedString = string | Record<string, string>;

/**
 * Custom HTML template overrides for auth emails.
 * Use {{variable}} placeholders for dynamic values.
 * When provided, replaces the default built-in template entirely.
 * Can be a single string (all locales) or a per-locale map for i18n.
 */
export interface EmailTemplateOverrides {
  /** Custom HTML for email verification. Variables: {{appName}}, {{verifyUrl}}, {{token}}, {{expiresInHours}} */
  verification?: LocalizedString;
  /** Custom HTML for password reset. Variables: {{appName}}, {{resetUrl}}, {{token}}, {{expiresInMinutes}} */
  passwordReset?: LocalizedString;
  /** Custom HTML for magic link login. Variables: {{appName}}, {{magicLinkUrl}}, {{expiresInMinutes}} */
  magicLink?: LocalizedString;
  /** Custom HTML for email OTP. Variables: {{appName}}, {{code}}, {{expiresInMinutes}} */
  emailOtp?: LocalizedString;
  /** Custom HTML for email change verification. Variables: {{appName}}, {{verifyUrl}}, {{token}}, {{newEmail}}, {{expiresInHours}} */
  emailChange?: LocalizedString;
}

/**
 * Custom email subject overrides. Use {{appName}} placeholder for the app name.
 * Defaults: "[{{appName}}] Verify your email", "[{{appName}}] Reset your password", etc.
 * Can be a single string (all locales) or a per-locale map for i18n.
 */
export interface EmailSubjectOverrides {
  verification?: LocalizedString;
  passwordReset?: LocalizedString;
  magicLink?: LocalizedString;
  emailOtp?: LocalizedString;
  emailChange?: LocalizedString;
}

export interface EmailConfig {
  provider: 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'cloudflare';
  /** Provider API key. Cloudflare Workers bindings do not require this. */
  apiKey?: string;
  from: string;
  domain?: string;
  region?: string;
  /** Cloudflare account ID for Email Service REST API delivery. */
  accountId?: string;
  /** Cloudflare Workers send_email binding name. Defaults to 'EMAIL'. */
  binding?: string;
  appName?: string;
  /** Default locale for auth emails when user has no preference. Default: 'en' */
  defaultLocale?: string;
  verifyUrl?: string;
  resetUrl?: string;
  /** Magic link URL template. Use {token} placeholder. e.g. 'https://app.com/auth/magic-link?token={token}' */
  magicLinkUrl?: string;
  /** Email change verification URL template. Use {token} placeholder. e.g. 'https://app.com/auth/verify-email-change?token={token}' */
  emailChangeUrl?: string;
  /** Custom HTML template overrides for auth emails. */
  templates?: EmailTemplateOverrides;
  /** Custom email subject line overrides. */
  subjects?: EmailSubjectOverrides;
}

// ─── Mail Hooks ───

export type MailType = 'verification' | 'passwordReset' | 'magicLink' | 'emailOtp' | 'emailChange';

export interface MailHookCtx {
  waitUntil(promise: Promise<unknown>): void;
}

export interface MailHooks {
  /**
   * Intercept outgoing emails. Can modify subject/html or reject (throw). Blocking, 5s timeout.
   * The optional `locale` parameter contains the resolved locale used for the email.
   */
  onSend?: (
    type: MailType,
    to: string,
    subject: string,
    html: string,
    ctx: MailHookCtx,
    locale?: string,
  ) =>
    | Promise<{ subject?: string; html?: string } | void>
    | { subject?: string; html?: string }
    | void;
}

export type SmsType = 'phoneOtp' | 'phoneLink';

export interface SmsHookCtx {
  waitUntil(promise: Promise<unknown>): void;
}

export interface SmsHooks {
  /**
   * Intercept outgoing SMS. Can modify body or reject (throw). Blocking, 5s timeout.
   */
  onSend?: (
    type: SmsType,
    to: string,
    body: string,
    ctx: SmsHookCtx,
  ) => Promise<{ body?: string } | void> | { body?: string } | void;
}

export interface AuthAccessCtx {
  request?: unknown;
  auth?: AuthContext | null;
  ip?: string;
}

export type AuthAccessRule = (
  input: Record<string, unknown> | null,
  ctx: AuthAccessCtx,
) => boolean | Promise<boolean>;

export interface AuthAccess {
  signUp?: AuthAccessRule;
  signIn?: AuthAccessRule;
  signInAnonymous?: AuthAccessRule;
  signInMagicLink?: AuthAccessRule;
  verifyMagicLink?: AuthAccessRule;
  signInPhone?: AuthAccessRule;
  verifyPhoneOtp?: AuthAccessRule;
  linkPhone?: AuthAccessRule;
  verifyLinkPhone?: AuthAccessRule;
  signInEmailOtp?: AuthAccessRule;
  verifyEmailOtp?: AuthAccessRule;
  mfaTotpEnroll?: AuthAccessRule;
  mfaTotpVerify?: AuthAccessRule;
  mfaVerify?: AuthAccessRule;
  mfaRecovery?: AuthAccessRule;
  mfaRecoveryCodesRegenerate?: AuthAccessRule;
  mfaTotpDelete?: AuthAccessRule;
  mfaFactors?: AuthAccessRule;
  requestPasswordReset?: AuthAccessRule;
  resetPassword?: AuthAccessRule;
  verifyEmail?: AuthAccessRule;
  changePassword?: AuthAccessRule;
  changeEmail?: AuthAccessRule;
  verifyEmailChange?: AuthAccessRule;
  passkeysRegisterOptions?: AuthAccessRule;
  passkeysRegister?: AuthAccessRule;
  passkeysAuthOptions?: AuthAccessRule;
  passkeysAuthenticate?: AuthAccessRule;
  passkeysList?: AuthAccessRule;
  passkeysDelete?: AuthAccessRule;
  getMe?: AuthAccessRule;
  updateProfile?: AuthAccessRule;
  getSessions?: AuthAccessRule;
  deleteSession?: AuthAccessRule;
  getIdentities?: AuthAccessRule;
  deleteIdentity?: AuthAccessRule;
  linkEmail?: AuthAccessRule;
  oauthRedirect?: AuthAccessRule;
  oauthCallback?: AuthAccessRule;
  oauthLinkStart?: AuthAccessRule;
  oauthLinkCallback?: AuthAccessRule;
  refresh?: AuthAccessRule;
  signOut?: AuthAccessRule;
}

export interface AuthHandlerHooks {
  enrich?: (
    auth: AuthContext,
    request: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface AuthHandlers {
  hooks?: AuthHandlerHooks;
  email?: MailHooks;
  sms?: SmsHooks;
}

// ─── SMS Config ───

export interface SmsConfig {
  provider: 'twilio' | 'messagebird' | 'vonage';
  /** Twilio Account SID */
  accountSid?: string;
  /** Twilio Auth Token */
  authToken?: string;
  /** MessageBird / Vonage API Key */
  apiKey?: string;
  /** Vonage API Secret */
  apiSecret?: string;
  /** Sender phone number in E.164 format (e.g. '+15551234567') */
  from: string;
}

// ─── CORS Config ───

export interface CorsConfig {
  origin?: string | string[];
  methods?: string[];
  credentials?: boolean;
  maxAge?: number;
}

// ─── Rate Limiting Config ───

export interface RateLimitGroupConfig {
  requests: number;
  window: string | number;
  /**
   * Optional Cloudflare Rate Limiting Binding override.
   * Applied by the CLI when synthesizing a temporary wrangler.toml for dev/deploy.
   */
  binding?: RateLimitBindingConfig;
}

export interface RateLimitBindingConfig {
  /** Disable the Cloudflare binding for this built-in group. */
  enabled?: boolean;
  /** Binding ceiling. Defaults to the framework safety-net value when omitted. */
  limit?: number;
  /** Cloudflare currently supports only 10s or 60s periods. */
  period?: 10 | 60;
  /** Optional custom namespace_id for the binding. */
  namespaceId?: string;
}

export interface RateLimitingConfig {
  [key: string]: RateLimitGroupConfig | undefined;
  global?: RateLimitGroupConfig;
  auth?: RateLimitGroupConfig;
  authSignin?: RateLimitGroupConfig;
  authSignup?: RateLimitGroupConfig;
  db?: RateLimitGroupConfig;
  storage?: RateLimitGroupConfig;
  functions?: RateLimitGroupConfig;
  events?: RateLimitGroupConfig;
}

// ─── Functions Config ───

export interface FunctionsConfig {
  scheduleFunctionTimeout?: string;
}

// ─── Cloudflare Config ───

export interface CloudflareConfig {
  /**
   * Additional portable numeric cron triggers to include at deploy time.
   * These wake the Worker's scheduled() handler even when not tied to a
   * specific schedule function. Uses five UTC fields with 1=Sunday through
   * 7=Saturday; provider-only aliases and L/W/# syntax are rejected.
   */
  extraCrons?: string[];
}

// ─── API Config ───

export interface ApiConfig {
  schemaEndpoint?: boolean | 'authenticated';
}

// ─── Analytics Config ───

export type AnalyticsLogsMode = 'auto' | 'do' | 'console' | 'off';

export interface AnalyticsConfig {
  /**
   * Destination for request access logs recorded by the logger middleware.
   * - 'auto' (default): Analytics Engine -> LogsDO -> console fallback.
   * - 'do': Write to LogsDO (bypassing Analytics Engine), falling back to console if LOGS is unbound.
   * - 'console': Write only to console (skips Analytics Engine and LogsDO).
   * - 'off': Disable request access logging completely.
   */
  logs?: AnalyticsLogsMode;
}

// ─── Service Key Config ───

export type ScopeString = string;

export interface ServiceKeyConstraints {
  expiresAt?: string;
  env?: string[];
  ipCidr?: string[];
}

export interface ServiceKeyEntry {
  kid: string;
  tier: 'root' | 'scoped';
  scopes: ScopeString[];
  constraints?: ServiceKeyConstraints;
  secretSource: 'dashboard' | 'inline';
  secretRef?: string;
  inlineSecret?: string;
  enabled?: boolean;
}

export interface ServiceKeysConfig {
  policyVersion?: number;
  keys: ServiceKeyEntry[];
}

// ─── Captcha Config ───

export interface CaptchaConfig {
  siteKey: string;
  /**
   * Local-development convenience only. Release configs must keep this value
   * out of source/bundles and provide TURNSTILE_SECRET as a runtime secret.
   * @deprecated Do not use in release configuration.
   */
  secretKey?: string;
  /**
   * Exact hostnames allowed to mint tokens for this widget. Release runtimes
   * also derive hostnames from baseUrl, CORS origins, auth redirects, and
   * passkey origins, but an explicit list is recommended for native WebViews.
   * Wildcards are deliberately unsupported.
   */
  hostnames?: string[];
  failMode?: 'open' | 'closed';
  siteverifyTimeout?: number;
}

// ─── KV/D1/Vectorize Config ───

export interface KvNamespaceRules {
  read?: (auth: AuthContext | null) => boolean;
  write?: (auth: AuthContext | null) => boolean;
}

export interface KvNamespaceConfig {
  binding: string;
  /**
   * Cloudflare KV namespace title. Omit to keep the generated project-scoped title.
   * An owned title cannot be changed in place.
   */
  title?: string;
  rules?: KvNamespaceRules;
}

export interface VectorizeConfig {
  binding?: string;
  /**
   * Cloudflare Vectorize index name. Omit to keep the generated project-scoped name.
   * An owned index name cannot be changed in place.
   */
  indexName?: string;
  dimensions: number;
  metric: 'cosine' | 'euclidean' | 'dot-product';
}

// ─── Push Config ───

/**
 * Optional endpoint overrides for FCM-related APIs.
 * Defaults to Google production URLs when omitted.
 * Used for testing with a mock FCM server.
 */
export interface PushFcmEndpoints {
  /** Google OAuth2 token endpoint. Default: 'https://oauth2.googleapis.com/token' */
  oauth2TokenUrl?: string;
  /** FCM HTTP v1 send endpoint. Default: 'https://fcm.googleapis.com/v1/projects/{projectId}/messages:send' */
  fcmSendUrl?: string;
  /** IID (Instance ID) API base URL. Default: 'https://iid.googleapis.com' */
  iidBaseUrl?: string;
}

export interface PushFcmConfig {
  projectId: string;
  /** Override FCM/OAuth2/IID endpoints for testing. Omit for production. */
  endpoints?: PushFcmEndpoints;
  /**
   * FCM Service Account JSON string. Fallback for environments where
   * the PUSH_FCM_SERVICE_ACCOUNT env var is not directly accessible.
   * Prefer the env var in production; this is primarily for test setups.
   */
  serviceAccount?: string;
}

export interface PushRules {
  /** Who can send push notifications. */
  send?: (auth: AuthContext | null, target: { userId: string }) => boolean;
  /** Who can subscribe devices to a push topic. Required when release is true. */
  subscribeTopic?: (auth: AuthContext | null, target: { topic: string }) => boolean | Promise<boolean>;
  /** Optional rule restricting push topic unsubscription. */
  unsubscribeTopic?: (auth: AuthContext | null, target: { topic: string }) => boolean | Promise<boolean>;
}

export type PushAccess = PushRules;

export interface PushHookCtx {
  request?: unknown;
  waitUntil(promise: Promise<unknown>): void;
}

export interface PushSendInput {
  kind: 'user' | 'users' | 'token' | 'topic' | 'broadcast';
  payload: Record<string, unknown>;
  userId?: string;
  userIds?: string[];
  token?: string;
  topic?: string;
  platform?: string;
}

export interface PushSendOutput {
  sent?: number;
  failed?: number;
  removed?: number;
  error?: string;
  raw?: unknown;
}

export interface PushHandlers {
  hooks?: {
    beforeSend?: (
      auth: AuthContext | null,
      input: PushSendInput,
      ctx: PushHookCtx,
    ) => Promise<PushSendInput | void> | PushSendInput | void;
    afterSend?: (
      auth: AuthContext | null,
      input: PushSendInput,
      output: PushSendOutput,
      ctx: PushHookCtx,
    ) => Promise<void> | void;
  };
}

export interface PushConfig {
  fcm?: PushFcmConfig;
  access?: PushAccess;
  handlers?: PushHandlers;
}

export interface DatabaseLiveConfig {
  /**
   * Enable or disable Database Live (DatabaseLiveDO) provisioning.
   * Presence of the `databaseLive` config block enables provisioning unless
   * explicitly set to `false`.
   */
  enabled?: boolean;
  authTimeoutMs?: number;
  batchThreshold?: number;
}

export interface HomepageContext {
  request: Request;
  env: Record<string, unknown>;
}

export type HomepageHandler = (
  ctx: HomepageContext,
) => Response | string | Record<string, unknown> | Promise<Response | string | Record<string, unknown>>;

export interface HomepageConfig {
  /** HTML body served at `/`. */
  html?: string;
  /** Plain-text body served at `/`. */
  text?: string;
  /** JSON body served at `/`. */
  json?: Record<string, unknown>;
  /** Redirect target path or URL for `/`. */
  redirect?: string;
  /** HTTP status code override (default: 200, or 302 with redirect). */
  status?: number;
  /** Extra headers applied to the `/` response. */
  headers?: Record<string, string>;
  /** Custom handler function for `/`. */
  handler?: HomepageHandler;
}

export interface FrontendConfig {
  /** Directory containing a prebuilt static frontend bundle. */
  directory: string;
  /** URL mount path for the frontend bundle. Default: '/'. */
  mountPath?: string;
  /** Whether HTML navigation requests should fall back to index.html. Default: false. */
  spaFallback?: boolean;
  /** Response headers applied to successfully served frontend assets. */
  headers?: Record<string, string>;
}

// ─── Top-level Config (§9) ───

export interface FlareBaseConfig {
  /** Optional canonical base URL for auth/OAuth redirects and runtime metadata. */
  baseUrl?: string;
  /** Business tables in the deployment's single database. */
  database?: DatabaseConfig;
  /** Release mode. false = rules bypassed (dev), true = enforce (prod). Default: false. */
  release?: boolean;

  auth?: AuthConfig;
  email?: EmailConfig;
  /** SMS provider configuration for phone authentication. */
  sms?: SmsConfig;
  /** Optional built static frontend bundle served by the FlareBase runtime. */
  frontend?: FrontendConfig;
  /** Optional custom handler or static response for GET/HEAD /. Default: 404. */
  homepage?: HomepageConfig | HomepageHandler;
  /** Admin Dashboard route configuration (/admin and /admin/api/*). */
  admin?: AdminConfig;
  storage?: StorageConfig;
  cors?: CorsConfig;
  databaseLive?: DatabaseLiveConfig;
  rateLimiting?: RateLimitingConfig;
  functions?: FunctionsConfig;
  cloudflare?: CloudflareConfig;
  api?: ApiConfig;
  analytics?: AnalyticsConfig;
  serviceKeys?: ServiceKeysConfig;
  plugins?: PluginInstance[];
  kv?: Record<string, KvNamespaceConfig>;
  vectorize?: Record<string, VectorizeConfig>;
  captcha?: boolean | CaptchaConfig;
  push?: PushConfig;
  /** Single room type shared by all room IDs. */
  room?: RoomConfig;
  /** Inline keyed stateful actors backed by the managed ActorDO Durable Object. */
  actors?: Record<string, ActorDefinition>;
}

export function getTableAccess(tableConfig?: TableConfig): TableAccess | undefined {
  return tableConfig?.access;
}

export function getTableHooks(tableConfig?: TableConfig): TableHooks | undefined {
  return tableConfig?.handlers?.hooks;
}

export function getStorageBucketAccess(
  bucketConfig?: StorageBucketConfig,
): StorageBucketAccess | undefined {
  return bucketConfig?.access;
}

export function getStorageHooks(bucketConfig?: StorageBucketConfig): StorageHooks | undefined {
  return bucketConfig?.handlers?.hooks;
}

export function getPushAccess(config?: PushConfig): PushAccess | undefined {
  return config?.access;
}

export function getPushHandlers(config?: PushConfig): PushHandlers | undefined {
  return config?.handlers;
}

export function getAuthAccess(config?: AuthConfig): AuthAccess | undefined {
  return config?.access;
}

export function getAuthHandlers(config?: FlareBaseConfig): AuthHandlers | undefined {
  return config?.auth?.handlers;
}

export function getAuthEnrichHandler(
  config?: FlareBaseConfig,
): AuthHandlerHooks['enrich'] | undefined {
  return getAuthHandlers(config)?.hooks?.enrich;
}

export function getMailHooks(config?: FlareBaseConfig): MailHooks | undefined {
  return getAuthHandlers(config)?.email;
}

/** Reject removed database layouts before a caller can fall back to an empty catalog. */
export function assertSingleD1ProjectConfig(config?: object): void {
  const raw = config as Record<string, unknown> | undefined;
  for (const key of ['databases', 'd1'] as const) {
    if (raw?.[key] !== undefined) {
      throw new Error(`config.${key} has been removed. Declare business tables in database.tables.`);
    }
  }
}

/** Resolve the flat catalog without writing plugin tables back into the input config. */
export function resolveDatabaseTables(config: FlareBaseConfig): Record<string, TableConfig> {
  assertSingleD1ProjectConfig(config);
  const database = config.database === undefined ? {} : config.database;
  const plugins = config.plugins ?? [];
  if (!database || typeof database !== 'object' || Array.isArray(database)
    || Object.keys(database).some((key) => key !== 'tables')) {
    throw new Error('database must be an object containing only tables.');
  }
  if (database.tables !== undefined
    && (!database.tables || typeof database.tables !== 'object' || Array.isArray(database.tables))) {
    throw new Error('database.tables must be an object.');
  }

  const seen = new Set<string>();
  const entries: [string, TableConfig][] = [];
  const addTables = (tables: Record<string, TableConfig>, owner: string) => {
    for (const [name, table] of Object.entries(tables)) {
      const canonical = name.toLowerCase();
      if (FORBIDDEN_OBJECT_KEYS.has(canonical) || !/^[a-z][a-z0-9_]*$/i.test(name) || canonical.startsWith('sqlite_')) {
        throw new Error(`${owner}: invalid or reserved table name '${name}'.`);
      }
      if (!table || typeof table !== 'object' || Array.isArray(table)) {
        throw new Error(`${owner}: table '${name}' must be an object.`);
      }
      if (table.storage !== undefined && table.storage !== 'd1' && table.storage !== 'do') {
        throw new Error(`${owner}: table '${name}' storage must be 'd1' or 'do'.`);
      }
      if (seen.has(canonical)) {
        throw new Error(`${owner}: duplicate business table '${name}'.`);
      }
      seen.add(canonical);
      entries.push([name, table]);
    }
  };
  addTables(database.tables ?? {}, 'database.tables');
  for (const plugin of plugins) {
    if (plugin.tables === undefined) continue;
    if (!plugin.tables || typeof plugin.tables !== 'object' || Array.isArray(plugin.tables)) {
      throw new Error(`Plugin '${plugin.name}': tables must be an object.`);
    }
    addTables(plugin.tables, `Plugin '${plugin.name}'`);
  }
  const storageByName = new Map(entries.map(([name, table]) => [name.toLowerCase(), table.storage ?? 'd1']));
  for (const [name, table] of entries) {
    for (const field of Object.values(table.schema ?? {})) {
      const ref = field && field.references;
      if (!ref) continue;
      const target = typeof ref === 'string' ? /^([^()\s]+)(?:\([^()\s]+\))?$/.exec(ref.trim())?.[1] : ref.table;
      // Auth-user references are metadata only, even when a business table has that name.
      if (!target || ['users', '_users', '_users_public'].includes(target.toLowerCase())) continue;
      const canonical = target.toLowerCase();
      if (table.storage === 'do' ? canonical !== name.toLowerCase() : storageByName.get(canonical) === 'do') {
        throw new Error(`Table '${name}' cannot declare a foreign key to '${target}' across storage boundaries.`);
      }
    }
    if (table.fts?.length) {
      // SQLite maintains shadow tables for the virtual table.
      const ftsName = `${name.toLowerCase()}_fts`;
      if ([ftsName, ...['data', 'idx', 'content', 'docsize', 'config'].map((part) => `${ftsName}_${part}`),
        ...['ai', 'ad', 'au'].map((trigger) => `${name.toLowerCase()}_${trigger}`)]
        .some((artifact) => seen.has(artifact))) {
        throw new Error(`A business table collides with the FTS objects for '${name}'.`);
      }
    }
  }
  return Object.fromEntries(entries);
}
