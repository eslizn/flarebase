import { normalizeCronExpression } from './cron.js';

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

// ─── Room Config v2 ───

/** Info about the player who triggered the action / lifecycle event. */
export interface RoomSender {
  userId: string;
  connectionId: string;
  role?: string;
  auth?: AuthContext;
}

interface RoomTableQuery<T> {
  doc(id: string): {
    get(): Promise<T>;
    update(data: Partial<T>): Promise<T>;
    delete(): Promise<void>;
  };
  getOne(id: string): Promise<T>;
  getList(): Promise<{
    items: T[];
    total: number | null;
    page: number | null;
    perPage: number | null;
    cursor: string | null;
    hasMore: boolean | null;
  }>;
  where(field: string, operator: string, value: unknown): RoomTableQuery<T>;
  orderBy(field: string, direction?: 'asc' | 'desc'): RoomTableQuery<T>;
  limit(size: number): RoomTableQuery<T>;
  after(cursor: string): RoomTableQuery<T>;
  search(query: string): RoomTableQuery<T>;
  count(): Promise<number>;
  insert(data: Partial<T>): Promise<T>;
  update(id: string, data: Partial<T>): Promise<T>;
  delete(id: string): Promise<void>;
}

/** Minimal structural contract compatible with Cloudflare D1PreparedStatement. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<{ success?: boolean; meta?: Record<string, unknown>; results?: unknown[] }>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[]; success?: boolean; meta?: Record<string, unknown> }>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

/** Minimal structural contract compatible with Cloudflare D1Database. */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ results?: T[]; success?: boolean; meta?: Record<string, unknown> }>>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

/** Lightweight parameterized SQL helper backed by the primary D1 binding. */
export interface FunctionSqlProxy {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number; lastRowId?: number }>;
  batch<T = Record<string, unknown>>(
    statements: Array<{ sql: string; params?: unknown[] }>,
  ): Promise<Array<{ results: T[] }>>;
}

/** KV proxy available in trusted server contexts (Functions, Rooms, Actors). */
export interface FunctionKvProxy {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ttl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ keys: string[]; cursor?: string }>;
}

/** Input for upserting a trusted external-provider identity into FlareBase auth. */
export interface UpsertExternalIdentityInput {
  /** Non-empty external identity provider identifier (1-64 chars). */
  provider: string;
  /** External unique subject identifier within the provider (1-255 chars). */
  providerUserId: string;
  /** Optional stable FlareBase user ID applied only when creating a new user. */
  userId?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  role?: string;
  locale?: string;
  customClaims?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  appMetadata?: Record<string, unknown>;
}

/** Admin auth surface available in trusted server contexts. */
export interface AdminAuthContext {
  getUser(userId: string): Promise<Record<string, unknown>>;
  listUsers(options?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ users: Record<string, unknown>[]; cursor?: string }>;
  createUser(data: {
    email: string;
    password: string;
    displayName?: string;
    role?: string;
  }): Promise<Record<string, unknown>>;
  updateUser(userId: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteUser(userId: string): Promise<void>;
  setCustomClaims(userId: string, claims: Record<string, unknown>): Promise<void>;
  revokeAllSessions(userId: string): Promise<void>;
  getUserByExternalIdentity(
    provider: string,
    providerUserId: string,
  ): Promise<Record<string, unknown> | null>;
  upsertExternalIdentity(input: UpsertExternalIdentityInput): Promise<{
    user: Record<string, unknown>;
    created: boolean;
  }>;
  createSession(
    userId: string,
    options?: {
      ip?: string;
      userAgent?: string;
      customClaims?: Record<string, unknown>;
    },
  ): Promise<{
    user: Record<string, unknown>;
    accessToken: string;
    refreshToken: string;
    sessionId: string;
  }>;
  exchangeWeChatMiniProgramCode(code: string): Promise<{
    openid: string;
    unionid?: string;
  }>;
}

/** Minimal structural contract compatible with Cloudflare Durable Object SqlStorageCursor. */
export interface SqlStorageCursorLike<T = Record<string, unknown>> extends Iterable<T> {
  toArray(): T[];
  one(): T;
  raw<U = unknown[]>(): IterableIterator<U>;
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** Minimal structural contract compatible with Cloudflare Durable Object SqlStorage. */
export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursorLike<T>;
  readonly databaseSize: number;
}

/** Minimal structural contract compatible with Cloudflare DurableObjectStorage. */
export interface DurableObjectStorageLike {
  readonly sql: SqlStorageLike;
  get<T = unknown>(key: string, options?: Record<string, unknown>): Promise<T | undefined>;
  get<T = unknown>(keys: string[], options?: Record<string, unknown>): Promise<Map<string, T>>;
  put<T = unknown>(key: string, value: T, options?: Record<string, unknown>): Promise<void>;
  put<T = unknown>(entries: Record<string, T>, options?: Record<string, unknown>): Promise<void>;
  delete(key: string, options?: Record<string, unknown>): Promise<boolean>;
  delete(keys: string[], options?: Record<string, unknown>): Promise<number>;
  deleteAll(options?: Record<string, unknown>): Promise<void>;
  list<T = unknown>(options?: {
    start?: string;
    startAfter?: string;
    end?: string;
    prefix?: string;
    reverse?: boolean;
    limit?: number;
  }): Promise<Map<string, T>>;
  getAlarm(options?: Record<string, unknown>): Promise<number | null>;
  setAlarm(scheduledTime: number | Date, options?: Record<string, unknown>): Promise<void>;
  deleteAlarm(options?: Record<string, unknown>): Promise<void>;
  transactionSync<T>(closure: () => T): T;
  transaction<T>(closure: (txn: unknown) => Promise<T>): Promise<T>;
  sync(): Promise<void>;
}

/** Semantic alarm API for stateful actors backed by DurableObjectStorage alarms. */
export interface ActorAlarmApi {
  set(scheduledTime: number | Date): Promise<void>;
  get(): Promise<number | null>;
  delete(): Promise<void>;
}

/** Metadata passed by Cloudflare when waking an actor via its scheduled alarm. */
export interface ActorAlarmInfo {
  retryCount: number;
  isRetry: boolean;
}

/** Handle bound to a single keyed actor instance. */
export interface FunctionActorStub {
  call<TResult = unknown>(method: string, payload?: unknown): Promise<TResult>;
}

/** Proxy for addressing keyed instances of a registered actor. */
export interface FunctionActorProxy {
  id(key: string): FunctionActorStub;
}

/** Trusted server admin context exposed inside actor handlers. */
export interface ActorAdminContext {
  table<T = Record<string, unknown>>(name: string): RoomTableProxy<T>;
  readonly d1: D1DatabaseLike;
  readonly sql: FunctionSqlProxy;
  readonly auth: AdminAuthContext;
  broadcast(channel: string, event: string, payload?: Record<string, unknown>): Promise<void>;
  functions: {
    call(name: string, data?: unknown): Promise<unknown>;
  };
  kv(namespace: string): FunctionKvProxy;
  actor(name: string): FunctionActorProxy;
  push: {
    send(userId: string, payload: Record<string, unknown>): Promise<{ sent: number; failed: number; removed: number }>;
    sendMany(userIds: string[], payload: Record<string, unknown>): Promise<{ sent: number; failed: number; removed: number }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Runtime context passed to ActorDefinition.onCall and ActorDefinition.onAlarm. */
export interface ActorContext<
  TMemory extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Registered actor name in config.actors. */
  readonly name: string;
  /** Instance routing key. */
  readonly key: string;
  /** Mutable in-memory object shared across calls while this DO instance remains warm. */
  readonly memory: TMemory;
  /** Native DO SQLite interface (equivalent to ctx.storage.sql). */
  readonly sql: SqlStorageLike;
  /** Native DO persistent storage (SQLite, KV, transactions, alarms). */
  readonly storage: DurableObjectStorageLike;
  /** Semantic alarm helper delegating to storage.setAlarm / getAlarm / deleteAlarm. */
  readonly alarm: ActorAlarmApi;
  /** Full trusted server admin context. */
  readonly admin: ActorAdminContext;
  /** Worker environment variables, secrets, and Cloudflare bindings. */
  readonly env: Record<string, unknown>;
  /** Delegates to DurableObjectState.waitUntil(). */
  waitUntil(promise: Promise<unknown>): void;
}

export type ActorConcurrencyMode = 'serial' | 'concurrent';

/** Definition for an inline keyed stateful actor registered under config.actors. */
export interface ActorDefinition<
  TMemory extends Record<string, unknown> = Record<string, unknown>,
> {
  /**
   * Execution concurrency for this actor instance.
   * - 'serial' (default): onCall and onAlarm run sequentially through a shared instance queue.
   * - 'concurrent': calls and alarms may interleave across await boundaries.
   */
  concurrency?: ActorConcurrencyMode;
  onCall(
    ctx: ActorContext<TMemory>,
    method: string,
    payload: unknown,
  ): Promise<unknown> | unknown;
  onAlarm?(
    ctx: ActorContext<TMemory>,
    info: ActorAlarmInfo,
  ): Promise<void> | void;
}

/** Primary database table available to trusted Room hooks and access callbacks. */
export interface RoomTableProxy<T = Record<string, unknown>> extends RoomTableQuery<T> {
  searchRelated(input: unknown): Promise<unknown>;
}

/** Admin context injected into Room handlers (ctx parameter). */
export interface RoomHandlerContext {
  admin: {
    table<T = Record<string, unknown>>(name: string): RoomTableProxy<T>;
    readonly d1: D1DatabaseLike;
    readonly sql: FunctionSqlProxy;
    readonly auth: AdminAuthContext;
    kv(namespace: string): FunctionKvProxy;
    actor(name: string): FunctionActorProxy;
    push: {
      send(userId: string, payload: { title?: string; body: string }): Promise<void>;
      sendMany(userIds: string[], payload: { title?: string; body: string }): Promise<void>;
    };
    broadcast(channel: string, event: string, data?: unknown): Promise<void>;
  };
}

/** Public member descriptor used by canonical room hooks. */
export interface RoomMemberInfo {
  memberId: string;
  userId: string;
  connectionId?: string;
  connectionCount?: number;
  role?: string;
}

export type RoomRuntimeTarget = 'rooms';

export interface RoomRuntimeConfig {
  /** Target runtime. */
  target?: RoomRuntimeTarget;
}

/**
 * Server-side Room API available inside handlers (room parameter).
 * All state mutations are server-only — clients can only read + subscribe + send().
 */
export interface RoomServerAPI {
  /** Room instance ID within this project. */
  roomId: string;
  /** Current shared state (visible to all clients). */
  getSharedState(): Record<string, unknown>;
  /** Mutate shared state via updater function. Delta auto-broadcast to all clients. */
  setSharedState(updater: (state: Record<string, unknown>) => Record<string, unknown>): void;

  /** Get a specific player's state by userId. */
  player(userId: string): Record<string, unknown>;
  /** Get all players: [userId, state][] */
  players(): Array<[string, Record<string, unknown>]>;
  /** Mutate a player's state. Delta unicast to that player only. */
  setPlayerState(
    userId: string,
    updater: (state: Record<string, unknown>) => Record<string, unknown>,
  ): void;

  /** Current server-only state (never sent to clients). */
  getServerState(): Record<string, unknown>;
  /** Mutate server-only state. No broadcast. */
  setServerState(updater: (state: Record<string, unknown>) => Record<string, unknown>): void;

  /** Broadcast a one-off message to all connected clients. options.exclude: userIds to skip. */
  sendMessage(type: string, data?: unknown, options?: { exclude?: string[] }): void;
  /** Send a one-off message to a specific user only (all their connections). */
  sendMessageTo(userId: string, type: string, data?: unknown): void;
  /** Forcefully disconnect a player. Triggers onLeave with reason='kicked'. */
  kick(userId: string): void;
  /** Immediately persist all 3 state areas to DO Storage. Use after critical state changes. */
  saveState(): Promise<void>;

  /** Schedule a named timer. Calls onTimer[name] after ms milliseconds. */
  setTimer(name: string, ms: number, data?: unknown): void;
  /** Cancel a named timer. No-op if timer doesn't exist. */
  clearTimer(name: string): void;

  /** Set developer-defined metadata (queryable via HTTP without joining). */
  setMetadata(data: Record<string, unknown>): void;
  /** Get current room metadata. */
  getMetadata(): Record<string, unknown>;
}

/** One room type, shared by all room IDs in the project. */
export interface RoomConfig {
  /** Reconnect grace period in ms. 0 = immediate onLeave on disconnect. Default: 30000 */
  reconnectTimeout?: number;
  /** Rate limits per second for room WebSocket traffic. Omitted scopes fall back to `actions`. */
  rateLimit?: {
    actions: number;
    signals?: number;
    admin?: number;
  };
  /** Maximum concurrent players. Default: 100 */
  maxPlayers?: number;
  /** Maximum state size in bytes (shared + all player states combined). Default: 1MB */
  maxStateSize?: number;
  /** How often to persist all 3 state areas to DO Storage (ms). Default: 60000 (1 minute). */
  stateSaveInterval?: number;
  /** Time after last save before persisted state is auto-deleted (ms). Default: 86400000 (24 hours). Acts as safety net for orphaned storage. */
  stateTTL?: number;
  /** Public room operation escape hatch for release mode. Default: false. */
  public?:
    | boolean
    | {
        metadata?: boolean;
        join?: boolean;
        action?: boolean;
      };
  /** Preferred access config for room operations. */
  access?: RoomAccess;
  /** Parallel runtime selection policy for room-sticky rollout. */
  runtime?: RoomRuntimeConfig;
  /** Canonical authoritative state config used by the unified Room runtime. */
  state?: RoomStateConfig;
  /** Canonical extension hooks used by the unified Room runtime. */
  hooks?: RoomHooks;
  /** Preferred handler groups. */
  handlers?: RoomHandlers;
}

export interface RoomAccess {
  metadata?: (
    auth: AuthContext | null,
    roomId: string,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  join?: (
    auth: AuthContext | null,
    roomId: string,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  action?: (
    auth: AuthContext | null,
    roomId: string,
    actionType: string,
    payload: unknown,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  signal?: (
    auth: AuthContext | null,
    roomId: string,
    event: string,
    payload: unknown,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
  admin?: (
    auth: AuthContext | null,
    roomId: string,
    operation: string,
    payload: unknown,
    ctx: RoomHandlerContext,
  ) => boolean | Promise<boolean>;
}

export type RoomCreateHandler = (
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
) => Promise<void> | void;

export type RoomJoinHandler = (
  sender: RoomSender,
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
) => Promise<void> | void;

export type RoomLeaveHandler = (
  sender: RoomSender,
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
  reason: 'leave' | 'disconnect' | 'kicked',
) => Promise<void> | void;

export type RoomDestroyHandler = (
  room: RoomServerAPI,
  ctx: RoomHandlerContext,
) => Promise<void> | void;

export type RoomActionHandlers = Record<
  string,
  (
    action: unknown,
    room: RoomServerAPI,
    sender: RoomSender,
    ctx: RoomHandlerContext,
  ) => Promise<unknown> | unknown
>;

export type RoomTimerHandlers = Record<
  string,
  (room: RoomServerAPI, ctx: RoomHandlerContext, data?: unknown) => Promise<void> | void
>;

export interface RoomLifecycleHandlers {
  onCreate?: RoomCreateHandler;
  onJoin?: RoomJoinHandler;
  onLeave?: RoomLeaveHandler;
  onDestroy?: RoomDestroyHandler;
}

export interface RoomStateConfig {
  actions?: RoomActionHandlers;
  timers?: RoomTimerHandlers;
}

export interface RoomMemberHooks {
  onJoin?: (
    member: RoomMemberInfo,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
  onLeave?: (
    member: RoomMemberInfo,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
    reason: string,
  ) => Promise<void> | void;
  onStateChange?: (
    member: RoomMemberInfo,
    state: Record<string, unknown>,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomStateHooks {
  onStateChange?: (
    delta: Record<string, unknown>,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomSignalHooks {
  beforeSend?: (
    event: string,
    payload: unknown,
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<unknown | false | void> | unknown | false | void;
  onSend?: (
    event: string,
    payload: unknown,
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomSessionHooks {
  onReconnect?: (
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
  onDisconnectTimeout?: (
    sender: RoomSender,
    room: RoomServerAPI,
    ctx: RoomHandlerContext,
  ) => Promise<void> | void;
}

export interface RoomHooks {
  lifecycle?: RoomLifecycleHandlers;
  members?: RoomMemberHooks;
  state?: RoomStateHooks;
  signals?: RoomSignalHooks;
  session?: RoomSessionHooks;
}

export interface RoomHandlers {
  lifecycle?: RoomLifecycleHandlers;
  actions?: RoomActionHandlers;
  timers?: RoomTimerHandlers;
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

export const ADMIN_MENU_ICONS = [
  'tables',
  'users',
  'storage',
  'functions',
  'push',
  'analytics',
  'events',
  'logs',
  'live',
  'email',
  'settings',
  'apiDocs',
  'folder',
  'fileText',
  'shoppingBag',
  'tag',
  'calendar',
  'inbox',
  'list',
  'star',
] as const;
export type AdminMenuIcon = (typeof ADMIN_MENU_ICONS)[number];

export const ADMIN_TABLE_TABS = ['records', 'schema', 'rules', 'sdk'] as const;
export type AdminTableTab = (typeof ADMIN_TABLE_TABS)[number];

export const ADMIN_COLUMN_FORMATS = [
  'text',
  'badge',
  'date',
  'datetime',
  'currency',
  'link',
  'image',
  'code',
  'masked',
  'json',
  'boolean',
] as const;
export type AdminColumnFormat = (typeof ADMIN_COLUMN_FORMATS)[number];

export const ADMIN_BADGE_TONES = [
  'neutral',
  'info',
  'success',
  'warning',
  'danger',
] as const;
export type AdminBadgeTone = (typeof ADMIN_BADGE_TONES)[number];

export const ADMIN_FIELD_WIDGETS = [
  'input',
  'textarea',
  'select',
  'json',
  'datetime',
  'number',
  'boolean',
] as const;
export type AdminFieldWidget = (typeof ADMIN_FIELD_WIDGETS)[number];

export const ADMIN_ACTION_SCOPES = ['row', 'bulk', 'page'] as const;
export type AdminActionScope = (typeof ADMIN_ACTION_SCOPES)[number];

export const ADMIN_ACTION_VARIANTS = ['default', 'primary', 'danger'] as const;
export type AdminActionVariant = (typeof ADMIN_ACTION_VARIANTS)[number];

export const ADMIN_ACTION_FIELD_TYPES = [
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'json',
] as const;
export type AdminActionFieldType = (typeof ADMIN_ACTION_FIELD_TYPES)[number];

export const ADMIN_FILTER_TYPES = ['select', 'boolean', 'text', 'number'] as const;
export type AdminFilterType = (typeof ADMIN_FILTER_TYPES)[number];

export const ADMIN_FILTER_OPERATORS = ['==', '!=', '>', '>=', '<', '<=', 'contains'] as const;
export type AdminFilterOperator = (typeof ADMIN_FILTER_OPERATORS)[number];

export type AdminFilterScalar = string | number | boolean | null;
export type AdminFilterTuple = [string, string, AdminFilterScalar | AdminFilterScalar[]];

export interface AdminTableOperations {
  create?: boolean;
  update?: boolean;
  delete?: boolean;
  import?: boolean;
  export?: boolean;
  duplicate?: boolean;
}

export interface ResolvedAdminTableOperations {
  create: boolean;
  update: boolean;
  delete: boolean;
  import: boolean;
  export: boolean;
  duplicate: boolean;
}

export interface AdminColumnConfig {
  field: string;
  label?: LocalizedString;
  width?: number;
  hidden?: boolean;
  hideInForm?: boolean;
  readonly?: boolean;
  format?: AdminColumnFormat;
  badgeColors?: Record<string, AdminBadgeTone>;
  currency?: string;
  widget?: AdminFieldWidget;
  placeholder?: LocalizedString;
  helpText?: LocalizedString;
}

export type AdminFieldFilterOption =
  | string
  | { label: LocalizedString; value: string | number | boolean };

export interface ResolvedAdminFieldFilterOption {
  label: LocalizedString;
  value: string | number | boolean;
}

export interface AdminFieldFilterConfig {
  field: string;
  label?: LocalizedString;
  type?: AdminFilterType;
  operator?: AdminFilterOperator;
  options?: AdminFieldFilterOption[];
}

export interface ResolvedAdminFieldFilterConfig {
  field: string;
  label: LocalizedString;
  type: AdminFilterType;
  operator: AdminFilterOperator;
  options?: ResolvedAdminFieldFilterOption[];
}

export interface AdminSortConfig {
  field: string;
  direction?: 'asc' | 'desc';
}

export interface ResolvedAdminSortConfig {
  field: string;
  direction: 'asc' | 'desc';
}

export interface AdminPresetViewConfig {
  id: string;
  label: LocalizedString;
  filter?: AdminFilterTuple[];
  sort?: AdminSortConfig;
}

export interface ResolvedAdminPresetViewConfig {
  id: string;
  label: LocalizedString;
  filter?: AdminFilterTuple[];
  sort?: ResolvedAdminSortConfig;
}

export interface AdminActionFieldConfig {
  name: string;
  label?: LocalizedString;
  type?: AdminActionFieldType;
  required?: boolean;
  placeholder?: LocalizedString;
  defaultValue?: string | number | boolean | Record<string, unknown> | unknown[];
  options?: AdminFieldFilterOption[];
}

export interface ResolvedAdminActionFieldConfig {
  name: string;
  label: LocalizedString;
  type: AdminActionFieldType;
  required?: boolean;
  placeholder?: LocalizedString;
  defaultValue?: string | number | boolean | Record<string, unknown> | unknown[];
  options?: ResolvedAdminFieldFilterOption[];
}

export interface AdminActionCondition {
  field: string;
  equals?: AdminFilterScalar;
  notEquals?: AdminFilterScalar;
  in?: AdminFilterScalar[];
}

export interface AdminActionConfirm {
  title: LocalizedString;
  message?: LocalizedString;
  confirmLabel?: LocalizedString;
}

export interface AdminActionResult {
  message?: LocalizedString;
  refresh?: boolean;
  redirectUrl?: string;
  data?: unknown;
}

export interface AdminMenuRuntimeContext {
  readonly menuId: string;
  readonly table?: string;
  readonly locale?: string;
  readonly adminUser: { id: string | null };
  readonly admin: ActorAdminContext;
  readonly storage?: Record<string, unknown>;
  readonly env: Record<string, unknown>;
  readonly request: Request;
  waitUntil(promise: Promise<unknown>): void;
}

export interface AdminActionHandlerContext extends AdminMenuRuntimeContext {
  readonly actionId: string;
  readonly scope: AdminActionScope;
  readonly ids: string[];
  readonly rows: Record<string, unknown>[];
  readonly id?: string;
  readonly row?: Record<string, unknown>;
  readonly input: Record<string, unknown>;
}

export interface AdminActionConfig {
  id: string;
  label: LocalizedString;
  scope?: AdminActionScope;
  icon?: AdminMenuIcon;
  variant?: AdminActionVariant;
  confirm?: AdminActionConfirm;
  fields?: AdminActionFieldConfig[];
  when?: AdminActionCondition;
  handler?: (ctx: AdminActionHandlerContext) => Promise<AdminActionResult | void> | AdminActionResult | void;
  href?: string;
  openInNewTab?: boolean;
}

export interface ResolvedAdminActionConfig {
  id: string;
  label: LocalizedString;
  scope: AdminActionScope;
  icon?: AdminMenuIcon;
  variant: AdminActionVariant;
  confirm?: AdminActionConfirm;
  fields?: ResolvedAdminActionFieldConfig[];
  when?: AdminActionCondition;
  hasHandler: boolean;
  href?: string;
  openInNewTab?: boolean;
}

export interface AdminCrudListParams {
  limit: number;
  offset: number;
  search?: string;
  sort?: string;
  filter?: AdminFilterTuple[];
  orFilter?: AdminFilterTuple[];
  includeTotal?: boolean;
  query: Record<string, string>;
}

export interface AdminCrudListResult {
  items: Record<string, unknown>[];
  total?: number | null;
  hasMore?: boolean;
}

export interface AdminTableCrudHandlers {
  list?: (
    ctx: AdminMenuRuntimeContext,
    params: AdminCrudListParams,
    defaultList: () => Promise<AdminCrudListResult>,
  ) => Promise<AdminCrudListResult> | AdminCrudListResult;
  create?: (
    ctx: AdminMenuRuntimeContext,
    data: Record<string, unknown>,
    defaultCreate: (override?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  update?: (
    ctx: AdminMenuRuntimeContext,
    id: string,
    data: Record<string, unknown>,
    defaultUpdate: (override?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  delete?: (
    ctx: AdminMenuRuntimeContext,
    id: string,
    defaultDelete: () => Promise<{ deleted: boolean } | void>,
  ) => Promise<{ deleted: boolean } | void> | { deleted: boolean } | void;
}

export interface AdminUiMountConfig {
  module?: string;
  tag?: string;
  iframeSrc?: string;
  props?: Record<string, unknown>;
}

export interface AdminCustomTabConfig extends AdminUiMountConfig {
  id: string;
  label: LocalizedString;
}

export interface AdminTableSlotsConfig {
  header?: AdminUiMountConfig;
  detailFooter?: AdminUiMountConfig;
}

export interface AdminTableMenuItem {
  kind?: 'table';
  /** Unique menu identifier (defaults to `table`). */
  id?: string;
  /** Business or plugin table name declared in database.tables or plugins. */
  table: string;
  /** Optional display label in the top-level sidebar. Defaults to the table name. */
  label?: LocalizedString;
  /** Optional sidebar section title. Items sharing a section are grouped in order of first appearance. */
  section?: LocalizedString;
  /** Optional built-in icon identifier. Defaults to 'tables'. */
  icon?: AdminMenuIcon;
  /** Optional tabs visible on the top-level collection page. Defaults to ['records']. */
  tabs?: AdminTableTab[];
  /** Declarative CRUD/import/export/duplicate flags enforced in both UI and /admin/api. */
  operations?: AdminTableOperations;
  /** Declarative column order, labels, widths, formatting, and form widget overrides. */
  columns?: AdminColumnConfig[];
  /** When true, hide schema fields not explicitly listed in `columns`. */
  hideUnspecifiedColumns?: boolean;
  /** Quick filter controls rendered above the table grid. */
  filters?: AdminFieldFilterConfig[];
  /** Preset view tabs with built-in filters and sort order. */
  views?: AdminPresetViewConfig[];
  /** Default sort order for records queries. */
  defaultSort?: AdminSortConfig;
  /** Default page size (1..500). */
  pageSize?: number;
  /** Custom row, bulk, and page actions backed by server handlers or links. */
  actions?: AdminActionConfig[];
  /** Additional tabs mounted via Web Component modules or sandboxed iframes. */
  customTabs?: AdminCustomTabConfig[];
  /** Extension slots inside the collection view and row detail drawer. */
  slots?: AdminTableSlotsConfig;
  /** Optional server-side CRUD handler overrides scoped to this menu item. */
  handlers?: AdminTableCrudHandlers;
}

export interface AdminPageMenuItem extends AdminUiMountConfig {
  kind: 'page';
  id: string;
  label: LocalizedString;
  section?: LocalizedString;
  icon?: AdminMenuIcon;
  actions?: AdminActionConfig[];
}

export interface AdminLinkMenuItem {
  kind: 'link';
  id?: string;
  label: LocalizedString;
  href: string;
  section?: LocalizedString;
  icon?: AdminMenuIcon;
  openInNewTab?: boolean;
}

export type AdminMenuItem = AdminTableMenuItem | AdminPageMenuItem | AdminLinkMenuItem;

export interface ResolvedAdminTableMenuItem {
  kind: 'table';
  id: string;
  table: string;
  label: LocalizedString;
  section?: LocalizedString;
  icon: AdminMenuIcon;
  tabs: AdminTableTab[];
  operations: ResolvedAdminTableOperations;
  columns?: AdminColumnConfig[];
  hideUnspecifiedColumns?: boolean;
  filters?: ResolvedAdminFieldFilterConfig[];
  views?: ResolvedAdminPresetViewConfig[];
  defaultSort?: ResolvedAdminSortConfig;
  pageSize?: number;
  actions?: ResolvedAdminActionConfig[];
  customTabs?: AdminCustomTabConfig[];
  slots?: AdminTableSlotsConfig;
}

export interface ResolvedAdminPageMenuItem extends AdminUiMountConfig {
  kind: 'page';
  id: string;
  label: LocalizedString;
  section?: LocalizedString;
  icon: AdminMenuIcon;
  actions?: ResolvedAdminActionConfig[];
}

export interface ResolvedAdminLinkMenuItem {
  kind: 'link';
  id: string;
  label: LocalizedString;
  href: string;
  section?: LocalizedString;
  icon: AdminMenuIcon;
  openInNewTab?: boolean;
}

export type ResolvedAdminMenuItem =
  | ResolvedAdminTableMenuItem
  | ResolvedAdminPageMenuItem
  | ResolvedAdminLinkMenuItem;

export const BUILTIN_ADMIN_LOCALES = ['en', 'zh-CN'] as const;
export type BuiltinAdminLocale = (typeof BUILTIN_ADMIN_LOCALES)[number];

export interface AdminI18nConfig {
  /** Optional default locale when user has no saved preference. If omitted, follows browser navigator.language. */
  defaultLocale?: string;
  /** Optional list of enabled locales shown in the Dashboard switcher. Defaults to ['en', 'zh-CN'] plus keys in messages. */
  locales?: string[];
  /** Optional per-locale dictionary overriding built-in keys or providing custom business keys. */
  messages?: Record<string, Record<string, string>>;
}

export interface ResolvedAdminI18nConfig {
  defaultLocale?: string;
  locales: string[];
  messages: Record<string, Record<string, string>>;
}

export interface AdminExtensionsConfig {
  /** Directory containing built static JS/Web Component extension modules. */
  directory: string;
  /** Optional list of relative `.js`/`.mjs` entry modules to verify and preload. */
  modules?: string[];
}

export interface ResolvedAdminExtensionsConfig {
  enabled: boolean;
  basePath: string;
  directory?: string;
  modules: string[];
}

export interface AdminConfig {
  /** Enable or disable built-in Admin Dashboard routes (/admin and /admin/api/*). Default: true. */
  enabled?: boolean;
  /** Optional business/plugin tables, custom pages, and links registered as top-level sidebar menu items. */
  menu?: AdminMenuItem[];
  /** Optional static JS/Web Component extension assets served under /admin/extensions/. */
  extensions?: AdminExtensionsConfig;
  /** Optional Dashboard & business menu internationalization configuration. */
  i18n?: AdminI18nConfig;
}

const STRIPPED_FUNCTION_MARKER = '__FLAREBASE_FUNCTION__';
const ADMIN_MENU_ICON_SET = new Set<string>(ADMIN_MENU_ICONS);
const ADMIN_TABLE_TAB_SET = new Set<string>(ADMIN_TABLE_TABS);
const ADMIN_COLUMN_FORMAT_SET = new Set<string>(ADMIN_COLUMN_FORMATS);
const ADMIN_BADGE_TONE_SET = new Set<string>(ADMIN_BADGE_TONES);
const ADMIN_FIELD_WIDGET_SET = new Set<string>(ADMIN_FIELD_WIDGETS);
const ADMIN_ACTION_SCOPE_SET = new Set<string>(ADMIN_ACTION_SCOPES);
const ADMIN_ACTION_VARIANT_SET = new Set<string>(ADMIN_ACTION_VARIANTS);
const ADMIN_ACTION_FIELD_TYPE_SET = new Set<string>(ADMIN_ACTION_FIELD_TYPES);
const ADMIN_FILTER_TYPE_SET = new Set<string>(ADMIN_FILTER_TYPES);
const ADMIN_FILTER_OPERATOR_SET = new Set<string>(ADMIN_FILTER_OPERATORS);
const ADMIN_OPERATION_KEYS = ['create', 'update', 'delete', 'import', 'export', 'duplicate'] as const;
const ADMIN_HANDLER_KEYS = ['list', 'create', 'update', 'delete'] as const;
const ADMIN_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ADMIN_LOCALE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const ADMIN_CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;
const ADMIN_MODULE_PATH_PATTERN = /^[a-zA-Z0-9._/-]+\.m?js$/;

const DEFAULT_ADMIN_TABLE_OPERATIONS: ResolvedAdminTableOperations = {
  create: true,
  update: true,
  delete: true,
  import: true,
  export: true,
  duplicate: false,
};

function isAdminFunctionLike(value: unknown): boolean {
  return typeof value === 'function' || value === STRIPPED_FUNCTION_MARKER;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateAdminLocaleCode(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || !ADMIN_LOCALE_PATTERN.test(value.trim())) {
    throw new Error(`${fieldPath} must be a valid locale tag (e.g. 'en', 'zh-CN').`);
  }
  return value.trim();
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function lookupLocalizedCandidate(map: Record<string, string>, candidate: string): string | undefined {
  const lower = candidate.toLowerCase();
  const aliases = [candidate];
  if (lower === 'zh-cn' || lower === 'zh-sg' || lower === 'zh-hans' || lower.startsWith('zh-hans-')) {
    aliases.push('zh-CN', 'zh-cn', 'zh-Hans', 'zh');
  } else if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower === 'zh-hant' || lower.startsWith('zh-hant-')) {
    aliases.push('zh-TW', 'zh-Hant', 'zh-HK');
  } else if (lower === 'zh') {
    aliases.push('zh-CN', 'zh-cn', 'zh-Hans');
  }
  const base = candidate.split(/[-_]/)[0];
  if (base && base !== candidate) aliases.push(base);

  for (const key of aliases) {
    if (Object.hasOwn(map, key) && typeof map[key] === 'string' && map[key].length > 0) {
      return map[key];
    }
    const keyLower = key.toLowerCase();
    for (const [entryKey, entryVal] of Object.entries(map)) {
      if (entryKey.toLowerCase() === keyLower && typeof entryVal === 'string' && entryVal.length > 0) {
        return entryVal;
      }
    }
  }
  return undefined;
}

export function resolveLocalizedString(
  value: LocalizedString | null | undefined,
  locale: string,
  fallbackLocale?: string,
): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;

  const fromLocale = lookupLocalizedCandidate(value, locale);
  if (fromLocale !== undefined) return fromLocale;
  if (fallbackLocale) {
    const fromFallback = lookupLocalizedCandidate(value, fallbackLocale);
    if (fromFallback !== undefined) return fromFallback;
  }
  const fromEn = lookupLocalizedCandidate(value, 'en');
  if (fromEn !== undefined) return fromEn;

  for (const entryVal of Object.values(value)) {
    if (typeof entryVal === 'string' && entryVal.length > 0) return entryVal;
  }
  return undefined;
}

export function resolveAdminI18n(config: FlareBaseConfig): ResolvedAdminI18nConfig {
  const raw = config.admin?.i18n;
  if (raw === undefined) {
    return { locales: [...BUILTIN_ADMIN_LOCALES], messages: {} };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('admin.i18n must be an object.');
  }

  const defaultLocale = raw.defaultLocale !== undefined
    ? validateAdminLocaleCode(raw.defaultLocale, 'admin.i18n.defaultLocale')
    : undefined;

  const messages: Record<string, Record<string, string>> = {};
  if (raw.messages !== undefined) {
    if (!raw.messages || typeof raw.messages !== 'object' || Array.isArray(raw.messages)) {
      throw new Error('admin.i18n.messages must be an object keyed by locale.');
    }
    for (const [localeKey, dict] of Object.entries(raw.messages)) {
      const validLocale = validateAdminLocaleCode(localeKey, `admin.i18n.messages['${localeKey}']`);
      if (!dict || typeof dict !== 'object' || Array.isArray(dict)) {
        throw new Error(`admin.i18n.messages['${localeKey}'] must be an object of key-value strings.`);
      }
      const cleanDict: Record<string, string> = {};
      for (const [msgKey, msgVal] of Object.entries(dict)) {
        if (!msgKey.trim() || hasControlChar(msgKey) || FORBIDDEN_OBJECT_KEYS.has(msgKey)) {
          throw new Error(`admin.i18n.messages['${localeKey}'] contains an invalid message key.`);
        }
        if (typeof msgVal !== 'string' || hasControlChar(msgVal) || msgVal.length > 2000) {
          throw new Error(`admin.i18n.messages['${localeKey}']['${msgKey}'] must be a string up to 2000 characters without control characters.`);
        }
        cleanDict[msgKey] = msgVal;
      }
      messages[validLocale] = cleanDict;
    }
  }

  const locales: string[] = [];
  const seen = new Set<string>();
  const addLocale = (code: string) => {
    const lower = code.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    locales.push(code);
  };

  if (raw.locales !== undefined) {
    if (!Array.isArray(raw.locales) || raw.locales.length === 0) {
      throw new Error('admin.i18n.locales must be a non-empty array.');
    }
    for (let i = 0; i < raw.locales.length; i += 1) {
      addLocale(validateAdminLocaleCode(raw.locales[i], `admin.i18n.locales[${i}]`));
    }
    if (defaultLocale) addLocale(defaultLocale);
  } else {
    for (const builtIn of BUILTIN_ADMIN_LOCALES) addLocale(builtIn);
    if (defaultLocale) addLocale(defaultLocale);
    for (const msgLocale of Object.keys(messages)) addLocale(msgLocale);
  }

  return {
    ...(defaultLocale !== undefined ? { defaultLocale } : {}),
    locales,
    messages,
  };
}

function validateAdminSingleText(value: unknown, fieldPath: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldPath} must be a string.`);
  }
  if (hasControlChar(value)) {
    throw new Error(`${fieldPath} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxLength) {
    throw new Error(`${fieldPath} must be between 1 and ${maxLength} characters.`);
  }
  return trimmed;
}

function validateAdminMenuText(value: unknown, fieldPath: string, maxLength = 40): LocalizedString {
  if (typeof value === 'string') {
    return validateAdminSingleText(value, fieldPath, maxLength);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      throw new Error(`${fieldPath} must be a non-empty string or locale map.`);
    }
    const localized: Record<string, string> = {};
    for (const [localeKey, textVal] of entries) {
      const validLocale = validateAdminLocaleCode(localeKey, `${fieldPath}['${localeKey}']`);
      localized[validLocale] = validateAdminSingleText(textVal, `${fieldPath}['${localeKey}']`, maxLength);
    }
    return localized;
  }
  throw new Error(`${fieldPath} must be a string or locale map.`);
}

function validateAdminSlug(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || !ADMIN_SLUG_PATTERN.test(value)) {
    throw new Error(`${fieldPath} must match ${ADMIN_SLUG_PATTERN.source}.`);
  }
  return value;
}

function validateAdminSafeUrl(
  value: unknown,
  fieldPath: string,
  options: { iframe?: boolean } = {},
): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldPath} must be a string.`);
  }
  if (hasControlChar(value)) {
    throw new Error(`${fieldPath} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${fieldPath} must be a non-empty URL.`);
  }
  if (trimmed.includes('\\')) {
    throw new Error(`${fieldPath} must not contain backslashes.`);
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      throw new Error(`${fieldPath} must not use protocol-relative URLs.`);
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldPath} must be a valid relative '/' path or HTTP(S) URL.`);
  }
  if (options.iframe) {
    if (parsed.protocol === 'https:') return trimmed;
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return trimmed;
    }
    throw new Error(`${fieldPath} must be a relative '/' path, https:// URL, or localhost http:// URL.`);
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    return trimmed;
  }
  throw new Error(`${fieldPath} must start with '/', 'https://', or 'http://'.`);
}

function validateAdminExtensionModulePath(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new Error(`${fieldPath} must be a non-empty relative JS/MJS module path.`);
  }
  if (hasControlChar(value) || value.includes('\\') || value.includes('?') || value.includes('#')) {
    throw new Error(`${fieldPath} contains disallowed characters.`);
  }
  if (value.startsWith('/')) {
    throw new Error(`${fieldPath} must be a relative path without a leading '/'.`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${fieldPath} must not contain empty, '.', or '..' path segments.`);
  }
  if (!ADMIN_MODULE_PATH_PATTERN.test(value)) {
    throw new Error(`${fieldPath} must be a valid relative '.js' or '.mjs' path.`);
  }
  return value;
}

function validateAdminCustomElementTag(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || !ADMIN_CUSTOM_ELEMENT_TAG_PATTERN.test(value)) {
    throw new Error(`${fieldPath} must be a valid lowercase custom element tag containing a hyphen.`);
  }
  return value;
}

function validateAdminFilterScalar(value: unknown): value is AdminFilterScalar {
  return value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value));
}

const ALLOWED_ADMIN_FILTER_OPERATORS = new Set([
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'contains',
  'contains-any',
  'in',
  'not in',
  'not-in',
]);

function validateAdminFilterTuples(value: unknown, fieldPath: string): AdminFilterTuple[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an array of [field, operator, value] tuples.`);
  }
  const tuples: AdminFilterTuple[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const tuple = value[i];
    const tuplePath = `${fieldPath}[${i}]`;
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      throw new Error(`${tuplePath} must be a [field, operator, value] tuple.`);
    }
    const [field, operator, operand] = tuple;
    if (typeof field !== 'string' || field.trim().length === 0 || hasControlChar(field) || FORBIDDEN_OBJECT_KEYS.has(field)) {
      throw new Error(`${tuplePath}[0] must be a non-empty valid field name.`);
    }
    if (typeof operator !== 'string' || !ALLOWED_ADMIN_FILTER_OPERATORS.has(operator)) {
      throw new Error(`${tuplePath}[1] must be a supported filter operator.`);
    }
    const isArrayOp = operator === 'in' || operator === 'not in' || operator === 'not-in' || operator === 'contains-any';
    if (isArrayOp) {
      if (!Array.isArray(operand) || !operand.every(validateAdminFilterScalar)) {
        throw new Error(`${tuplePath}[2] must be an array of scalar values for operator '${operator}'.`);
      }
      tuples.push([field, operator, [...operand]]);
    } else {
      if (!validateAdminFilterScalar(operand)) {
        throw new Error(`${tuplePath}[2] must be a string, number, boolean, or null.`);
      }
      tuples.push([field, operator, operand]);
    }
  }
  return tuples;
}

function normalizeAdminFieldOptions(
  value: unknown,
  fieldPath: string,
): ResolvedAdminFieldFilterOption[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an array.`);
  }
  return value.map((option, idx) => {
    const optPath = `${fieldPath}[${idx}]`;
    if (typeof option === 'string') {
      const label = validateAdminMenuText(option, optPath, 80);
      return { label, value: option };
    }
    if (!option || typeof option !== 'object' || Array.isArray(option)) {
      throw new Error(`${optPath} must be a string or { label, value } object.`);
    }
    const raw = option as Record<string, unknown>;
    const label = validateAdminMenuText(raw.label, `${optPath}.label`, 80);
    const optValue = raw.value;
    if (
      typeof optValue !== 'string'
      && typeof optValue !== 'boolean'
      && !(typeof optValue === 'number' && Number.isFinite(optValue))
    ) {
      throw new Error(`${optPath}.value must be a string, number, or boolean.`);
    }
    return { label, value: optValue };
  });
}

function validateAdminSort(value: unknown, fieldPath: string): ResolvedAdminSortConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an object.`);
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.field !== 'string' || raw.field.trim().length === 0 || hasControlChar(raw.field)) {
    throw new Error(`${fieldPath}.field must be a non-empty string.`);
  }
  const direction = raw.direction ?? 'asc';
  if (direction !== 'asc' && direction !== 'desc') {
    throw new Error(`${fieldPath}.direction must be 'asc' or 'desc'.`);
  }
  return { field: raw.field.trim(), direction };
}

function resolveAdminUiMount(
  raw: Record<string, unknown>,
  fieldPath: string,
  hasExtensionsDir: boolean,
): AdminUiMountConfig {
  const hasTag = raw.tag !== undefined;
  const hasIframe = raw.iframeSrc !== undefined;
  const hasModule = raw.module !== undefined;
  if (!hasTag && !hasIframe) {
    throw new Error(`${fieldPath} must specify either 'tag' or 'iframeSrc'.`);
  }
  if (hasTag && hasIframe) {
    throw new Error(`${fieldPath} cannot specify both 'tag' and 'iframeSrc'.`);
  }
  if (hasModule && !hasTag) {
    throw new Error(`${fieldPath}.module requires '${fieldPath}.tag'.`);
  }
  const result: AdminUiMountConfig = {};
  if (hasTag) {
    result.tag = validateAdminCustomElementTag(raw.tag, `${fieldPath}.tag`);
  }
  if (hasModule) {
    if (!hasExtensionsDir) {
      throw new Error(`${fieldPath}.module requires admin.extensions.directory to be configured.`);
    }
    result.module = validateAdminExtensionModulePath(raw.module, `${fieldPath}.module`);
  }
  if (hasIframe) {
    result.iframeSrc = validateAdminSafeUrl(raw.iframeSrc, `${fieldPath}.iframeSrc`, { iframe: true });
  }
  if (raw.props !== undefined) {
    if (!raw.props || typeof raw.props !== 'object' || Array.isArray(raw.props)) {
      throw new Error(`${fieldPath}.props must be an object.`);
    }
    result.props = raw.props as Record<string, unknown>;
  }
  return result;
}

function resolveAdminActions(
  value: unknown,
  fieldPath: string,
  allowedScopes: readonly AdminActionScope[],
  defaultScope: AdminActionScope,
): ResolvedAdminActionConfig[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an array.`);
  }
  const allowedSet = new Set<string>(allowedScopes);
  const seenIds = new Set<string>();
  const resolved: ResolvedAdminActionConfig[] = [];

  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    const actionPath = `${fieldPath}[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${actionPath} must be an object.`);
    }
    const raw = entry as Record<string, unknown>;
    const id = validateAdminSlug(raw.id, `${actionPath}.id`);
    if (seenIds.has(id.toLowerCase())) {
      throw new Error(`${actionPath}.id '${id}' is duplicated.`);
    }
    seenIds.add(id.toLowerCase());

    const label = validateAdminMenuText(raw.label, `${actionPath}.label`);
    const scope = raw.scope ?? defaultScope;
    if (typeof scope !== 'string' || !ADMIN_ACTION_SCOPE_SET.has(scope) || !allowedSet.has(scope)) {
      throw new Error(`${actionPath}.scope must be one of: ${allowedScopes.join(', ')}.`);
    }

    let icon: AdminMenuIcon | undefined;
    if (raw.icon !== undefined) {
      if (typeof raw.icon !== 'string' || !ADMIN_MENU_ICON_SET.has(raw.icon)) {
        throw new Error(`${actionPath}.icon must be one of: ${ADMIN_MENU_ICONS.join(', ')}.`);
      }
      icon = raw.icon as AdminMenuIcon;
    }

    const variant = raw.variant ?? 'default';
    if (typeof variant !== 'string' || !ADMIN_ACTION_VARIANT_SET.has(variant)) {
      throw new Error(`${actionPath}.variant must be one of: ${ADMIN_ACTION_VARIANTS.join(', ')}.`);
    }

    const hasHandler = raw.handler !== undefined;
    const hasHref = raw.href !== undefined;
    if (hasHandler === hasHref) {
      throw new Error(`${actionPath} must specify exactly one of 'handler' or 'href'.`);
    }
    if (hasHandler && !isAdminFunctionLike(raw.handler)) {
      throw new Error(`${actionPath}.handler must be a function.`);
    }
    const href = hasHref ? validateAdminSafeUrl(raw.href, `${actionPath}.href`) : undefined;
    if (raw.openInNewTab !== undefined && typeof raw.openInNewTab !== 'boolean') {
      throw new Error(`${actionPath}.openInNewTab must be a boolean.`);
    }

    let confirm: AdminActionConfirm | undefined;
    if (raw.confirm !== undefined) {
      if (!raw.confirm || typeof raw.confirm !== 'object' || Array.isArray(raw.confirm)) {
        throw new Error(`${actionPath}.confirm must be an object.`);
      }
      const rawConfirm = raw.confirm as Record<string, unknown>;
      confirm = {
        title: validateAdminMenuText(rawConfirm.title, `${actionPath}.confirm.title`, 80),
        ...(rawConfirm.message !== undefined
          ? { message: validateAdminMenuText(rawConfirm.message, `${actionPath}.confirm.message`, 500) }
          : {}),
        ...(rawConfirm.confirmLabel !== undefined
          ? { confirmLabel: validateAdminMenuText(rawConfirm.confirmLabel, `${actionPath}.confirm.confirmLabel`, 40) }
          : {}),
      };
    }

    let fields: ResolvedAdminActionFieldConfig[] | undefined;
    if (raw.fields !== undefined) {
      if (!Array.isArray(raw.fields)) {
        throw new Error(`${actionPath}.fields must be an array.`);
      }
      const seenFields = new Set<string>();
      fields = raw.fields.map((fieldEntry, fi) => {
        const fPath = `${actionPath}.fields[${fi}]`;
        if (!fieldEntry || typeof fieldEntry !== 'object' || Array.isArray(fieldEntry)) {
          throw new Error(`${fPath} must be an object.`);
        }
        const rf = fieldEntry as Record<string, unknown>;
        if (typeof rf.name !== 'string' || rf.name.trim().length === 0 || hasControlChar(rf.name)) {
          throw new Error(`${fPath}.name must be a non-empty string.`);
        }
        const name = rf.name.trim();
        if (seenFields.has(name)) {
          throw new Error(`${fPath}.name '${name}' is duplicated.`);
        }
        seenFields.add(name);
        const fType = rf.type ?? 'text';
        if (typeof fType !== 'string' || !ADMIN_ACTION_FIELD_TYPE_SET.has(fType)) {
          throw new Error(`${fPath}.type must be one of: ${ADMIN_ACTION_FIELD_TYPES.join(', ')}.`);
        }
        if (rf.required !== undefined && typeof rf.required !== 'boolean') {
          throw new Error(`${fPath}.required must be a boolean.`);
        }
        const fLabel = rf.label === undefined
          ? name
          : validateAdminMenuText(rf.label, `${fPath}.label`, 60);
        const placeholder = rf.placeholder === undefined
          ? undefined
          : validateAdminMenuText(rf.placeholder, `${fPath}.placeholder`, 120);
        const options = rf.options === undefined
          ? undefined
          : normalizeAdminFieldOptions(rf.options, `${fPath}.options`);
        return {
          name,
          label: fLabel,
          type: fType as AdminActionFieldType,
          ...(rf.required !== undefined ? { required: rf.required } : {}),
          ...(placeholder !== undefined ? { placeholder } : {}),
          ...(rf.defaultValue !== undefined ? { defaultValue: rf.defaultValue as ResolvedAdminActionFieldConfig['defaultValue'] } : {}),
          ...(options !== undefined ? { options } : {}),
        };
      });
    }

    let when: AdminActionCondition | undefined;
    if (raw.when !== undefined) {
      if (!raw.when || typeof raw.when !== 'object' || Array.isArray(raw.when)) {
        throw new Error(`${actionPath}.when must be an object.`);
      }
      const rw = raw.when as Record<string, unknown>;
      if (typeof rw.field !== 'string' || rw.field.trim().length === 0 || hasControlChar(rw.field)) {
        throw new Error(`${actionPath}.when.field must be a non-empty string.`);
      }
      const hasEquals = Object.hasOwn(rw, 'equals');
      const hasNotEquals = Object.hasOwn(rw, 'notEquals');
      const hasIn = Object.hasOwn(rw, 'in');
      if (!hasEquals && !hasNotEquals && !hasIn) {
        throw new Error(`${actionPath}.when must specify at least one of 'equals', 'notEquals', or 'in'.`);
      }
      if (hasEquals && !validateAdminFilterScalar(rw.equals)) {
        throw new Error(`${actionPath}.when.equals must be a scalar value.`);
      }
      if (hasNotEquals && !validateAdminFilterScalar(rw.notEquals)) {
        throw new Error(`${actionPath}.when.notEquals must be a scalar value.`);
      }
      if (hasIn && (!Array.isArray(rw.in) || rw.in.length === 0 || !rw.in.every(validateAdminFilterScalar))) {
        throw new Error(`${actionPath}.when.in must be a non-empty array of scalar values.`);
      }
      when = {
        field: rw.field.trim(),
        ...(hasEquals ? { equals: rw.equals as AdminFilterScalar } : {}),
        ...(hasNotEquals ? { notEquals: rw.notEquals as AdminFilterScalar } : {}),
        ...(hasIn ? { in: [...(rw.in as AdminFilterScalar[])] } : {}),
      };
    }

    resolved.push({
      id,
      label,
      scope: scope as AdminActionScope,
      ...(icon !== undefined ? { icon } : {}),
      variant: variant as AdminActionVariant,
      ...(confirm !== undefined ? { confirm } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(when !== undefined ? { when } : {}),
      hasHandler,
      ...(href !== undefined ? { href } : {}),
      ...(raw.openInNewTab !== undefined ? { openInNewTab: raw.openInNewTab as boolean } : {}),
    });
  }

  return resolved;
}

export function resolveAdminExtensions(config: FlareBaseConfig): ResolvedAdminExtensionsConfig {
  if (config.admin === undefined) {
    return { enabled: false, basePath: '/admin/extensions', modules: [] };
  }
  if (!config.admin || typeof config.admin !== 'object' || Array.isArray(config.admin)) {
    throw new Error('admin must be an object.');
  }
  if (config.admin.enabled !== undefined && typeof config.admin.enabled !== 'boolean') {
    throw new Error('admin.enabled must be a boolean.');
  }
  const raw = config.admin.extensions;
  if (raw === undefined) {
    return { enabled: false, basePath: '/admin/extensions', modules: [] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('admin.extensions must be an object.');
  }
  if (typeof raw.directory !== 'string' || hasControlChar(raw.directory) || raw.directory.trim().length === 0) {
    throw new Error('admin.extensions.directory must be a non-empty string without control characters.');
  }
  const directory = raw.directory.trim();
  const modules: string[] = [];
  if (raw.modules !== undefined) {
    if (!Array.isArray(raw.modules)) {
      throw new Error('admin.extensions.modules must be an array.');
    }
    const seen = new Set<string>();
    for (let i = 0; i < raw.modules.length; i += 1) {
      const mod = validateAdminExtensionModulePath(raw.modules[i], `admin.extensions.modules[${i}]`);
      if (seen.has(mod)) {
        throw new Error(`admin.extensions.modules contains duplicate module '${mod}'.`);
      }
      seen.add(mod);
      modules.push(mod);
    }
  }
  return {
    enabled: true,
    basePath: '/admin/extensions',
    directory,
    modules,
  };
}

function resolveSingleAdminMenuItem(
  entry: unknown,
  itemPath: string,
  index: number,
  tables: Record<string, TableConfig>,
  hasExtensionsDir: boolean,
  defaultLinkIdPrefix = 'link',
): ResolvedAdminMenuItem {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${itemPath} must be an object.`);
  }
  const raw = entry as Record<string, unknown>;
  const kind = raw.kind ?? 'table';
  if (kind !== 'table' && kind !== 'page' && kind !== 'link') {
    throw new Error(`${itemPath}.kind must be 'table', 'page', or 'link'.`);
  }

  const validateIcon = (): AdminMenuIcon => {
    if (raw.icon === undefined) return 'tables';
    if (typeof raw.icon !== 'string' || !ADMIN_MENU_ICON_SET.has(raw.icon)) {
      throw new Error(`${itemPath}.icon must be one of: ${ADMIN_MENU_ICONS.join(', ')}.`);
    }
    return raw.icon as AdminMenuIcon;
  };
  const validateSection = (): LocalizedString | undefined =>
    raw.section === undefined
      ? undefined
      : validateAdminMenuText(raw.section, `${itemPath}.section`);

  if (kind === 'link') {
    const id = raw.id === undefined
      ? `${defaultLinkIdPrefix}-${index}`
      : validateAdminSlug(raw.id, `${itemPath}.id`);
    const label = validateAdminMenuText(raw.label, `${itemPath}.label`);
    const href = validateAdminSafeUrl(raw.href, `${itemPath}.href`);
    if (raw.openInNewTab !== undefined && typeof raw.openInNewTab !== 'boolean') {
      throw new Error(`${itemPath}.openInNewTab must be a boolean.`);
    }
    const icon = validateIcon();
    const section = validateSection();
    return {
      kind: 'link',
      id,
      label,
      href,
      ...(section !== undefined ? { section } : {}),
      icon,
      ...(raw.openInNewTab !== undefined ? { openInNewTab: raw.openInNewTab } : {}),
    };
  }

  if (kind === 'page') {
    const id = validateAdminSlug(raw.id, `${itemPath}.id`);
    const label = validateAdminMenuText(raw.label, `${itemPath}.label`);
    const icon = validateIcon();
    const section = validateSection();
    const mount = resolveAdminUiMount(raw, itemPath, hasExtensionsDir);
    const actions = raw.actions === undefined
      ? undefined
      : resolveAdminActions(raw.actions, `${itemPath}.actions`, ['page'], 'page');
    return {
      kind: 'page',
      id,
      label,
      ...(section !== undefined ? { section } : {}),
      icon,
      ...mount,
      ...(actions !== undefined ? { actions } : {}),
    };
  }

  // kind === 'table'
  if (typeof raw.table !== 'string' || raw.table.length === 0 || raw.table.trim() !== raw.table) {
    throw new Error(`${itemPath}.table must be a non-empty table name without surrounding whitespace.`);
  }
  const table = raw.table;
  if (!Object.hasOwn(tables, table)) {
    throw new Error(`${itemPath}.table '${table}' is not declared in database.tables or plugins.`);
  }
  const id = raw.id === undefined ? table : validateAdminSlug(raw.id, `${itemPath}.id`);
  const label = raw.label === undefined
    ? table
    : validateAdminMenuText(raw.label, `${itemPath}.label`);
  const icon = validateIcon();
  const section = validateSection();

  let tabs: AdminTableTab[] = ['records'];
  if (raw.tabs !== undefined) {
    if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) {
      throw new Error(`${itemPath}.tabs must be a non-empty array.`);
    }
    const seenTabs = new Set<string>();
    const nextTabs: AdminTableTab[] = [];
    for (let t = 0; t < raw.tabs.length; t += 1) {
      const tab = raw.tabs[t];
      if (typeof tab !== 'string' || !ADMIN_TABLE_TAB_SET.has(tab)) {
        throw new Error(`${itemPath}.tabs[${t}] must be one of: ${ADMIN_TABLE_TABS.join(', ')}.`);
      }
      if (seenTabs.has(tab)) {
        throw new Error(`${itemPath}.tabs contains duplicate tab '${tab}'.`);
      }
      seenTabs.add(tab);
      nextTabs.push(tab as AdminTableTab);
    }
    tabs = nextTabs;
  }

  const operations: ResolvedAdminTableOperations = { ...DEFAULT_ADMIN_TABLE_OPERATIONS };
  if (raw.operations !== undefined) {
    if (!raw.operations || typeof raw.operations !== 'object' || Array.isArray(raw.operations)) {
      throw new Error(`${itemPath}.operations must be an object.`);
    }
    const rawOps = raw.operations as Record<string, unknown>;
    const allowedOpSet = new Set<string>(ADMIN_OPERATION_KEYS);
    for (const [key, val] of Object.entries(rawOps)) {
      if (!allowedOpSet.has(key)) {
        throw new Error(`${itemPath}.operations.${key} is not a supported operation.`);
      }
      if (val !== undefined && typeof val !== 'boolean') {
        throw new Error(`${itemPath}.operations.${key} must be a boolean.`);
      }
      if (typeof val === 'boolean') {
        operations[key as keyof ResolvedAdminTableOperations] = val;
      }
    }
  }

  let columns: AdminColumnConfig[] | undefined;
  if (raw.columns !== undefined) {
    if (!Array.isArray(raw.columns)) {
      throw new Error(`${itemPath}.columns must be an array.`);
    }
    const seenCols = new Set<string>();
    columns = raw.columns.map((col, ci) => {
      const colPath = `${itemPath}.columns[${ci}]`;
      if (!col || typeof col !== 'object' || Array.isArray(col)) {
        throw new Error(`${colPath} must be an object.`);
      }
      const rc = col as Record<string, unknown>;
      if (typeof rc.field !== 'string' || rc.field.trim().length === 0 || hasControlChar(rc.field)) {
        throw new Error(`${colPath}.field must be a non-empty string.`);
      }
      const field = rc.field.trim();
      if (seenCols.has(field)) {
        throw new Error(`${colPath}.field '${field}' is duplicated.`);
      }
      seenCols.add(field);
      const nextCol: AdminColumnConfig = { field };
      if (rc.label !== undefined) nextCol.label = validateAdminMenuText(rc.label, `${colPath}.label`, 60);
      if (rc.width !== undefined) {
        if (typeof rc.width !== 'number' || !Number.isInteger(rc.width) || rc.width < 60 || rc.width > 800) {
          throw new Error(`${colPath}.width must be an integer between 60 and 800.`);
        }
        nextCol.width = rc.width;
      }
      for (const boolKey of ['hidden', 'hideInForm', 'readonly'] as const) {
        if (rc[boolKey] !== undefined) {
          if (typeof rc[boolKey] !== 'boolean') {
            throw new Error(`${colPath}.${boolKey} must be a boolean.`);
          }
          nextCol[boolKey] = rc[boolKey] as boolean;
        }
      }
      if (rc.format !== undefined) {
        if (typeof rc.format !== 'string' || !ADMIN_COLUMN_FORMAT_SET.has(rc.format)) {
          throw new Error(`${colPath}.format must be one of: ${ADMIN_COLUMN_FORMATS.join(', ')}.`);
        }
        nextCol.format = rc.format as AdminColumnFormat;
      }
      if (rc.badgeColors !== undefined) {
        if (!rc.badgeColors || typeof rc.badgeColors !== 'object' || Array.isArray(rc.badgeColors)) {
          throw new Error(`${colPath}.badgeColors must be an object mapping values to badge tones.`);
        }
        const badgeColors: Record<string, AdminBadgeTone> = {};
        for (const [k, tone] of Object.entries(rc.badgeColors as Record<string, unknown>)) {
          if (typeof tone !== 'string' || !ADMIN_BADGE_TONE_SET.has(tone)) {
            throw new Error(`${colPath}.badgeColors['${k}'] must be one of: ${ADMIN_BADGE_TONES.join(', ')}.`);
          }
          badgeColors[k] = tone as AdminBadgeTone;
        }
        nextCol.badgeColors = badgeColors;
      }
      if (rc.currency !== undefined) {
        nextCol.currency = validateAdminSingleText(rc.currency, `${colPath}.currency`, 10);
      }
      if (rc.widget !== undefined) {
        if (typeof rc.widget !== 'string' || !ADMIN_FIELD_WIDGET_SET.has(rc.widget)) {
          throw new Error(`${colPath}.widget must be one of: ${ADMIN_FIELD_WIDGETS.join(', ')}.`);
        }
        nextCol.widget = rc.widget as AdminFieldWidget;
      }
      if (rc.placeholder !== undefined) {
        nextCol.placeholder = validateAdminMenuText(rc.placeholder, `${colPath}.placeholder`, 120);
      }
      if (rc.helpText !== undefined) {
        nextCol.helpText = validateAdminMenuText(rc.helpText, `${colPath}.helpText`, 240);
      }
      return nextCol;
    });
  }

  if (raw.hideUnspecifiedColumns !== undefined && typeof raw.hideUnspecifiedColumns !== 'boolean') {
    throw new Error(`${itemPath}.hideUnspecifiedColumns must be a boolean.`);
  }

  let filters: ResolvedAdminFieldFilterConfig[] | undefined;
  if (raw.filters !== undefined) {
    if (!Array.isArray(raw.filters)) {
      throw new Error(`${itemPath}.filters must be an array.`);
    }
    filters = raw.filters.map((filter, fi) => {
      const fPath = `${itemPath}.filters[${fi}]`;
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
        throw new Error(`${fPath} must be an object.`);
      }
      const rf = filter as Record<string, unknown>;
      if (typeof rf.field !== 'string' || rf.field.trim().length === 0 || hasControlChar(rf.field)) {
        throw new Error(`${fPath}.field must be a non-empty string.`);
      }
      const field = rf.field.trim();
      const type = rf.type ?? 'text';
      if (typeof type !== 'string' || !ADMIN_FILTER_TYPE_SET.has(type)) {
        throw new Error(`${fPath}.type must be one of: ${ADMIN_FILTER_TYPES.join(', ')}.`);
      }
      const operator = rf.operator ?? (type === 'text' ? 'contains' : '==');
      if (typeof operator !== 'string' || !ADMIN_FILTER_OPERATOR_SET.has(operator)) {
        throw new Error(`${fPath}.operator must be one of: ${ADMIN_FILTER_OPERATORS.join(', ')}.`);
      }
      const fLabel = rf.label === undefined ? field : validateAdminMenuText(rf.label, `${fPath}.label`, 60);
      const options = rf.options === undefined
        ? undefined
        : normalizeAdminFieldOptions(rf.options, `${fPath}.options`);
      return {
        field,
        label: fLabel,
        type: type as AdminFilterType,
        operator: operator as AdminFilterOperator,
        ...(options !== undefined ? { options } : {}),
      };
    });
  }

  let views: ResolvedAdminPresetViewConfig[] | undefined;
  if (raw.views !== undefined) {
    if (!Array.isArray(raw.views)) {
      throw new Error(`${itemPath}.views must be an array.`);
    }
    const seenViews = new Set<string>();
    views = raw.views.map((view, vi) => {
      const vPath = `${itemPath}.views[${vi}]`;
      if (!view || typeof view !== 'object' || Array.isArray(view)) {
        throw new Error(`${vPath} must be an object.`);
      }
      const rv = view as Record<string, unknown>;
      const vId = validateAdminSlug(rv.id, `${vPath}.id`);
      if (seenViews.has(vId.toLowerCase())) {
        throw new Error(`${vPath}.id '${vId}' is duplicated.`);
      }
      seenViews.add(vId.toLowerCase());
      const vLabel = validateAdminMenuText(rv.label, `${vPath}.label`);
      const filter = rv.filter === undefined
        ? undefined
        : validateAdminFilterTuples(rv.filter, `${vPath}.filter`);
      const sort = rv.sort === undefined
        ? undefined
        : validateAdminSort(rv.sort, `${vPath}.sort`);
      return {
        id: vId,
        label: vLabel,
        ...(filter !== undefined ? { filter } : {}),
        ...(sort !== undefined ? { sort } : {}),
      };
    });
  }

  const defaultSort = raw.defaultSort === undefined
    ? undefined
    : validateAdminSort(raw.defaultSort, `${itemPath}.defaultSort`);

  let pageSize: number | undefined;
  if (raw.pageSize !== undefined) {
    if (typeof raw.pageSize !== 'number' || !Number.isInteger(raw.pageSize) || raw.pageSize < 1 || raw.pageSize > 500) {
      throw new Error(`${itemPath}.pageSize must be an integer between 1 and 500.`);
    }
    pageSize = raw.pageSize;
  }

  const actions = raw.actions === undefined
    ? undefined
    : resolveAdminActions(raw.actions, `${itemPath}.actions`, ADMIN_ACTION_SCOPES, 'row');

  let customTabs: AdminCustomTabConfig[] | undefined;
  if (raw.customTabs !== undefined) {
    if (!Array.isArray(raw.customTabs)) {
      throw new Error(`${itemPath}.customTabs must be an array.`);
    }
    const seenCustomTabs = new Set<string>();
    customTabs = raw.customTabs.map((tab, ti) => {
      const tPath = `${itemPath}.customTabs[${ti}]`;
      if (!tab || typeof tab !== 'object' || Array.isArray(tab)) {
        throw new Error(`${tPath} must be an object.`);
      }
      const rt = tab as Record<string, unknown>;
      const tId = validateAdminSlug(rt.id, `${tPath}.id`);
      if (ADMIN_TABLE_TAB_SET.has(tId.toLowerCase())) {
        throw new Error(`${tPath}.id '${tId}' collides with a built-in table tab.`);
      }
      if (seenCustomTabs.has(tId.toLowerCase())) {
        throw new Error(`${tPath}.id '${tId}' is duplicated.`);
      }
      seenCustomTabs.add(tId.toLowerCase());
      const tLabel = validateAdminMenuText(rt.label, `${tPath}.label`);
      const mount = resolveAdminUiMount(rt, tPath, hasExtensionsDir);
      return { id: tId, label: tLabel, ...mount };
    });
  }

  let slots: AdminTableSlotsConfig | undefined;
  if (raw.slots !== undefined) {
    if (!raw.slots || typeof raw.slots !== 'object' || Array.isArray(raw.slots)) {
      throw new Error(`${itemPath}.slots must be an object.`);
    }
    const rs = raw.slots as Record<string, unknown>;
    slots = {};
    for (const [slotName, slotValue] of Object.entries(rs)) {
      if (slotName !== 'header' && slotName !== 'detailFooter') {
        throw new Error(`${itemPath}.slots.${slotName} is not a supported slot.`);
      }
      if (slotValue === undefined) continue;
      if (!slotValue || typeof slotValue !== 'object' || Array.isArray(slotValue)) {
        throw new Error(`${itemPath}.slots.${slotName} must be an object.`);
      }
      slots[slotName] = resolveAdminUiMount(slotValue as Record<string, unknown>, `${itemPath}.slots.${slotName}`, hasExtensionsDir);
    }
  }

  if (raw.handlers !== undefined) {
    if (!raw.handlers || typeof raw.handlers !== 'object' || Array.isArray(raw.handlers)) {
      throw new Error(`${itemPath}.handlers must be an object.`);
    }
    const allowedHandlers = new Set<string>(ADMIN_HANDLER_KEYS);
    for (const [key, fn] of Object.entries(raw.handlers as Record<string, unknown>)) {
      if (!allowedHandlers.has(key)) {
        throw new Error(`${itemPath}.handlers.${key} is not a supported CRUD handler.`);
      }
      if (fn !== undefined && !isAdminFunctionLike(fn)) {
        throw new Error(`${itemPath}.handlers.${key} must be a function.`);
      }
    }
  }

  return {
    kind: 'table',
    id,
    table,
    label,
    ...(section !== undefined ? { section } : {}),
    icon,
    tabs,
    operations,
    ...(columns !== undefined ? { columns } : {}),
    ...(raw.hideUnspecifiedColumns !== undefined ? { hideUnspecifiedColumns: raw.hideUnspecifiedColumns as boolean } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(views !== undefined ? { views } : {}),
    ...(defaultSort !== undefined ? { defaultSort } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(actions !== undefined ? { actions } : {}),
    ...(customTabs !== undefined ? { customTabs } : {}),
    ...(slots !== undefined ? { slots } : {}),
  };
}

export function resolveAdminMenu(config: FlareBaseConfig): ResolvedAdminMenuItem[] {
  const extensions = resolveAdminExtensions(config);
  const appMenu = config.admin?.menu;
  if (appMenu !== undefined && !Array.isArray(appMenu)) {
    throw new Error('admin.menu must be an array.');
  }

  const tables = resolveDatabaseTables(config);
  const seenAppIds = new Set<string>();
  const seenPluginIds = new Set<string>();
  const resolved: ResolvedAdminMenuItem[] = [];

  const appEntries = appMenu ?? [];
  for (let i = 0; i < appEntries.length; i += 1) {
    const item = resolveSingleAdminMenuItem(
      appEntries[i],
      `admin.menu[${i}]`,
      i,
      tables,
      extensions.enabled,
    );
    const canonicalId = item.id.toLowerCase();
    if (seenAppIds.has(canonicalId)) {
      throw new Error(`admin.menu[${i}]: id '${item.id}' is already registered in admin.menu.`);
    }
    seenAppIds.add(canonicalId);
    resolved.push(item);
  }

  for (const plugin of config.plugins ?? []) {
    if (!plugin?.adminMenu) continue;
    if (!Array.isArray(plugin.adminMenu)) {
      throw new Error(`plugins['${plugin.name}'].adminMenu must be an array.`);
    }
    const pluginSlug = plugin.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin';
    for (let i = 0; i < plugin.adminMenu.length; i += 1) {
      const item = resolveSingleAdminMenuItem(
        plugin.adminMenu[i],
        `plugins['${plugin.name}'].adminMenu[${i}]`,
        i,
        tables,
        extensions.enabled,
        `plugin-${pluginSlug}-link`,
      );
      const canonicalId = item.id.toLowerCase();
      if (seenAppIds.has(canonicalId)) {
        // Explicit app config overrides plugin-contributed menu entries with the same id.
        continue;
      }
      if (seenPluginIds.has(canonicalId)) {
        throw new Error(`plugins['${plugin.name}'].adminMenu[${i}]: id '${item.id}' is already registered by another plugin.`);
      }
      seenPluginIds.add(canonicalId);
      resolved.push(item);
    }
  }

  return resolved;
}

export function validateAdminConfig(config: FlareBaseConfig): void {
  resolveAdminI18n(config);
  resolveAdminExtensions(config);
  resolveAdminMenu(config);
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

export function normalizeFrontendMountPath(mountPath: string | undefined): string {
  if (!mountPath) return '/';
  const trimmed = mountPath.trim();
  if (!trimmed || trimmed === '/') return '/';
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped || '/';
}

const RESERVED_FRONTEND_MOUNT_PREFIXES = ['/admin', '/api', '/internal'] as const;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateFrontendMountPath(mountPath: string): string {
  if (typeof mountPath !== 'string' || mountPath.trim().length === 0) {
    throw new Error('frontend.mountPath must be a non-empty string when provided.');
  }
  if (!mountPath.startsWith('/')) {
    throw new Error('frontend.mountPath must start with "/".');
  }
  if (mountPath !== mountPath.trim() || hasControlOrWhitespace(mountPath)) {
    throw new Error('frontend.mountPath must not contain whitespace or control characters.');
  }
  if (mountPath.includes('\\') || mountPath.includes('?') || mountPath.includes('#')) {
    throw new Error('frontend.mountPath cannot contain backslashes, query strings, or fragments.');
  }
  if (mountPath.includes('//')) {
    throw new Error('frontend.mountPath must not contain repeated slashes.');
  }
  const normalized = normalizeFrontendMountPath(mountPath);
  if (normalized === '/') {
    return '/';
  }
  const segments = normalized.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('frontend.mountPath must be a clean path without empty, ".", or ".." segments.');
  }
  for (const prefix of RESERVED_FRONTEND_MOUNT_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new Error(`frontend.mountPath cannot overlap with reserved ${prefix} routes.`);
    }
  }
  return normalized;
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

export function normalizeCaptchaHostname(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('*')) return null;
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (
      parsed.username
      || parsed.password
      || parsed.port
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
    ) return null;
    return parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
  } catch {
    return null;
  }
}

function captchaHostnameFromUrl(value: string): string | null {
  const trimmed = value.trim().replace(/\*$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      !['http:', 'https:'].includes(parsed.protocol)
      || parsed.username
      || parsed.password
    ) return null;
    const hostname = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    return hostname.includes('*') ? null : hostname;
  } catch {
    return null;
  }
}

/**
 * Resolve exact Turnstile hostnames from explicit CAPTCHA configuration and
 * the public application origins already present in FlareBase config.
 */
export function resolveCaptchaHostnames(config: FlareBaseConfig): string[] {
  const hostnames = new Set<string>();
  const addHostname = (value: unknown) => {
    if (typeof value !== 'string') return;
    const hostname = normalizeCaptchaHostname(value);
    if (hostname) hostnames.add(hostname);
  };
  const addUrl = (value: unknown) => {
    if (typeof value !== 'string') return;
    const hostname = captchaHostnameFromUrl(value);
    if (hostname) hostnames.add(hostname);
  };

  if (config.captcha && typeof config.captcha === 'object') {
    for (const hostname of config.captcha.hostnames ?? []) addHostname(hostname);
  }
  addUrl(config.baseUrl);
  const corsOrigins = Array.isArray(config.cors?.origin)
    ? config.cors.origin
    : [config.cors?.origin];
  for (const origin of corsOrigins) addUrl(origin);
  for (const redirect of config.auth?.allowedRedirectUrls ?? []) addUrl(redirect);
  const passkeyOrigins = Array.isArray(config.auth?.passkeys?.origin)
    ? config.auth.passkeys.origin
    : [config.auth?.passkeys?.origin];
  for (const origin of passkeyOrigins) addUrl(origin);

  return Array.from(hostnames).sort();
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

export function getRoomAccess(roomConfig?: RoomConfig): RoomAccess | undefined {
  return roomConfig?.access;
}

export function getRoomStateConfig(
  roomConfig?: RoomConfig,
): RoomStateConfig | undefined {
  if (roomConfig?.state) return roomConfig.state;
  const handlers = roomConfig?.handlers;
  if (!handlers?.actions && !handlers?.timers) return undefined;
  return {
    actions: handlers.actions,
    timers: handlers.timers,
  };
}

export function getRoomHooks(roomConfig?: RoomConfig): RoomHooks | undefined {
  if (roomConfig?.hooks) return roomConfig.hooks;
  const handlers = roomConfig?.handlers;
  if (!handlers?.lifecycle) return undefined;
  return {
    lifecycle: handlers.lifecycle,
  };
}

export function getRoomHandlers(roomConfig?: RoomConfig): RoomHandlers | undefined {
  const state = getRoomStateConfig(roomConfig);
  const hooks = getRoomHooks(roomConfig);
  if (!state?.actions && !state?.timers && !hooks?.lifecycle) {
    return undefined;
  }
  return {
    actions: state?.actions,
    timers: state?.timers,
    lifecycle: hooks?.lifecycle,
  };
}

export function getRoomLifecycleHandlers(
  roomConfig?: RoomConfig,
): RoomLifecycleHandlers | undefined {
  return getRoomHooks(roomConfig)?.lifecycle;
}

export function getRoomActionHandlers(
  roomConfig?: RoomConfig,
): RoomActionHandlers | undefined {
  return getRoomStateConfig(roomConfig)?.actions;
}

export function getRoomTimerHandlers(
  roomConfig?: RoomConfig,
): RoomTimerHandlers | undefined {
  return getRoomStateConfig(roomConfig)?.timers;
}

/**
 * Collect the plugin function identities that share the application registry.
 * A logical name is exclusive across plugins and app files, independently of
 * trigger type or HTTP method.
 */
export function resolvePluginFunctions(
  plugins?: readonly PluginInstance[],
  occupiedNames?: ReadonlySet<string>,
): Map<string, { pluginName: string; definition: FunctionDefinition }> {
  const result = new Map<string, { pluginName: string; definition: FunctionDefinition }>();
  for (const plugin of plugins ?? []) {
    for (const [name, definition] of Object.entries(plugin.functions ?? {})) {
      const segments = name.split('/');
      if (segments[0] === '__hook__' || segments.some(
        segment => FORBIDDEN_OBJECT_KEYS.has(segment)
          || !/^[A-Za-z0-9._~-]+$/.test(segment)
          || segment === '.'
          || segment === '..',
      )) {
        throw new Error(`Plugin '${plugin.name}': invalid or reserved function name '${name}'.`);
      }
      const previous = result.get(name);
      if (previous || occupiedNames?.has(name)) {
        throw new Error(
          `Duplicate function name '${name}': plugin '${plugin.name}' and `
          + (previous ? `plugin '${previous.pluginName}'.` : 'an application function.'),
        );
      }
      result.set(name, { pluginName: plugin.name, definition });
    }
  }
  return result;
}

function validatePlugins(config: FlareBaseConfig): void {
  if (config.plugins === undefined) return;
  if (!Array.isArray(config.plugins)) {
    throw new Error('plugins must be an array. Example: plugins: [stripePlugin({...})]');
  }
  const seen = new Set<string>();
  for (const plugin of config.plugins) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name) {
      throw new Error('Each plugin must have a "name" property.');
    }
    if (Object.hasOwn(plugin, 'dbBlock') || Object.hasOwn(plugin, 'provider')) {
      throw new Error(`Plugin '${plugin.name}': dbBlock and provider have been removed. Plugin tables use the primary database.`);
    }
    if (plugin.pluginApiVersion !== CURRENT_PLUGIN_API_VERSION) {
      throw new Error(
        `Plugin '${plugin.name}' targets pluginApiVersion '${String(plugin.pluginApiVersion)}', `
          + `but this FlareBase build requires '${CURRENT_PLUGIN_API_VERSION}'. `
          + 'Rebuild the plugin against the current @flarebase/plugin-core version.',
      );
    }
    if (seen.has(plugin.name)) throw new Error(`Duplicate plugin: '${plugin.name}'.`);
    seen.add(plugin.name);
  }
  for (const [name, { pluginName, definition }] of resolvePluginFunctions(config.plugins)) {
    if (definition?.trigger?.type !== 'schedule') continue;
    try {
      normalizeCronExpression(definition.trigger.cron);
    } catch (error) {
      throw new Error(
        `Plugin '${pluginName}' schedule function '${name}' has an invalid cron: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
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

const VALID_ANALYTICS_LOGS_MODES: readonly AnalyticsLogsMode[] = ['auto', 'do', 'console', 'off'];

function validateAnalyticsConfig(config: FlareBaseConfig): void {
  if (config.analytics === undefined) return;
  if (!config.analytics || typeof config.analytics !== 'object' || Array.isArray(config.analytics)) {
    throw new Error('analytics must be an object.');
  }
  if (
    config.analytics.logs !== undefined
    && (typeof config.analytics.logs !== 'string' || !VALID_ANALYTICS_LOGS_MODES.includes(config.analytics.logs))
  ) {
    throw new Error(
      `analytics.logs must be one of: ${VALID_ANALYTICS_LOGS_MODES.join(', ')}.`,
    );
  }
}

function validateActorsConfig(
  config: FlareBaseConfig,
  options: { allowStrippedFunctions: boolean },
): void {
  if (config.actors === undefined) return;
  if (!config.actors || typeof config.actors !== 'object' || Array.isArray(config.actors)) {
    throw new Error('actors must be an object mapping actor names to ActorDefinition objects.');
  }
  const isHandler = (value: unknown): boolean =>
    typeof value === 'function' || (options.allowStrippedFunctions && value === STRIPPED_FUNCTION_MARKER);

  for (const [name, definition] of Object.entries(config.actors)) {
    if (name.trim().length === 0 || name.length > 128 || name.includes('\0')) {
      throw new Error(`actors['${name}']: actor name must be a non-empty string up to 128 characters without null bytes.`);
    }
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new Error(`actors['${name}'] must be an ActorDefinition object.`);
    }
    if (
      definition.concurrency !== undefined
      && definition.concurrency !== 'serial'
      && definition.concurrency !== 'concurrent'
    ) {
      throw new Error(`actors['${name}'].concurrency must be 'serial' or 'concurrent'.`);
    }
    if (!isHandler(definition.onCall)) {
      throw new Error(`actors['${name}'].onCall must be a function.`);
    }
    if (definition.onAlarm !== undefined && !isHandler(definition.onAlarm)) {
      throw new Error(`actors['${name}'].onAlarm must be a function when provided.`);
    }
  }
}

export function materializeConfig(config: FlareBaseConfig): FlareBaseConfig {
  if (!config || typeof config !== 'object') {
    return {};
  }

  assertSingleD1ProjectConfig(config);
  if (config.auth && (Object.hasOwn(config.auth, 'provider') || Object.hasOwn(config.auth, 'connectionString'))) {
    throw new Error('auth.provider and auth.connectionString have been removed. Authentication uses the primary DB binding.');
  }

  if ((config as FlareBaseConfig & { [MATERIALIZED_CONFIG]?: true })[MATERIALIZED_CONFIG]) {
    return config;
  }

  validatePlugins(config);
  validateAnalyticsConfig(config);
  validateActorsConfig(config, { allowStrippedFunctions: true });
  resolveDatabaseTables(config);
  validateAdminConfig(config);

  assertNoLegacyConfigAliases(config);
  normalizeRoomConfig(config);
  normalizeServiceKeysShorthand(config);
  if (config.frontend?.mountPath !== undefined) {
    validateFrontendMountPath(config.frontend.mountPath);
  }

  return config;
}

/**
 * Normalize `secret` shorthand on service key entries to the canonical
 * `secretSource: 'inline'` + `inlineSecret` form.
 *
 * This allows users to write:
 *   { kid: 'dev', tier: 'root', scopes: ['*'], secret: 'sk-xxx' }
 * instead of:
 *   { kid: 'dev', tier: 'root', scopes: ['*'], secretSource: 'inline', inlineSecret: 'sk-xxx' }
 */
function normalizeServiceKeysShorthand(config: FlareBaseConfig): void {
  if (!config.serviceKeys?.keys?.length) return;
  for (const entry of config.serviceKeys.keys) {
    const raw = entry as ServiceKeyEntry & { secret?: string };
    if (raw.secret && !raw.secretSource) {
      raw.secretSource = 'inline';
      raw.inlineSecret = raw.secret;
      delete raw.secret;
    }
  }
}

function hasOwnKey(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function legacyConfigError(path: string, guidance: string): Error {
  return new Error(`Legacy config syntax is no longer supported at ${path}. ${guidance}`);
}

const MATERIALIZED_CONFIG = Symbol.for('flarebase.config.materialized');

function hasEquivalentRecordValues(
  left: object | undefined,
  right: object | undefined,
): boolean {
  if (!left || !right) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => rightRecord[key] === leftRecord[key]);
}

function normalizeRoomConfig(config: FlareBaseConfig): void {
  const roomConfig = config.room;
  if (!roomConfig) return;
  const handlers = roomConfig.handlers;
  if (!handlers) return;

  if (
    handlers.actions &&
    roomConfig.state?.actions &&
    !hasEquivalentRecordValues(roomConfig.state.actions, handlers.actions)
  ) {
    throw new Error(
      `room cannot define both handlers.actions and state.actions. Use the canonical state.actions shape only once.`,
    );
  }
  if (
    handlers.timers &&
    roomConfig.state?.timers &&
    !hasEquivalentRecordValues(roomConfig.state.timers, handlers.timers)
  ) {
    throw new Error(
      `room cannot define both handlers.timers and state.timers. Use the canonical state.timers shape only once.`,
    );
  }
  if (
    handlers.lifecycle &&
    roomConfig.hooks?.lifecycle &&
    !hasEquivalentRecordValues(roomConfig.hooks.lifecycle, handlers.lifecycle)
  ) {
    throw new Error(
      `room cannot define both handlers.lifecycle and hooks.lifecycle. Use the canonical hooks.lifecycle shape only once.`,
    );
  }

  if (handlers.actions || handlers.timers) {
    roomConfig.state ??= {};
    if (!roomConfig.state.actions && handlers.actions) {
      roomConfig.state.actions = handlers.actions;
    }
    if (!roomConfig.state.timers && handlers.timers) {
      roomConfig.state.timers = handlers.timers;
    }
  }

  if (handlers.lifecycle) {
    roomConfig.hooks ??= {};
    if (!roomConfig.hooks.lifecycle) {
      roomConfig.hooks.lifecycle = handlers.lifecycle;
    }
  }
}

function assertNoLegacyConfigAliases(config: FlareBaseConfig): void {
  const authConfig = config.auth as Record<string, unknown> | undefined;
  if (authConfig && hasOwnKey(authConfig, 'shardCount')) {
    throw legacyConfigError(
      'auth.shardCount',
      'Auth shards are fixed internally now, so remove shardCount from the config.',
    );
  }

  const functionsConfig = config.functions as Record<string, unknown> | undefined;
  if (functionsConfig && hasOwnKey(functionsConfig, 'hookTimeout')) {
    throw legacyConfigError(
      'functions.hookTimeout',
      'Blocking auth/storage hook timeouts are fixed internally. Remove hookTimeout and use functions.scheduleFunctionTimeout only for scheduled functions.',
    );
  }

  const validateTableAliases = (owner: string, tables: Record<string, TableConfig>) => {
    for (const [tableName, tableConfig] of Object.entries(tables)) {
      const path = `${owner}.${tableName}`;
      if (Object.hasOwn(tableConfig, 'rules')) {
        throw legacyConfigError(`${path}.rules`, `Use ${path}.access instead.`);
      }
      for (const [fieldName, fieldConfig] of Object.entries(tableConfig.schema ?? {})) {
        if (fieldConfig && Object.hasOwn(fieldConfig, 'ref')) {
          throw legacyConfigError(`${path}.schema.${fieldName}.ref`, 'Use references instead.');
        }
      }
      for (const [index, migration] of (tableConfig.migrations ?? []).entries()) {
        const migrationPath = `${path}.migrations[${index}]`;
        if (Object.hasOwn(migration, 'upPg')) {
          throw legacyConfigError(`${migrationPath}.upPg`, 'Use up with SQLite migration SQL.');
        }
        if (typeof migration.description !== 'string' || migration.description.trim().length === 0) {
          throw new Error(`${migrationPath}.description is required. Add a short summary such as "Add slug column".`);
        }
      }
    }
  };
  validateTableAliases('database.tables', config.database?.tables ?? {});
  for (const plugin of config.plugins ?? []) {
    validateTableAliases(`plugins.${plugin.name}.tables`, plugin.tables ?? {});
  }

  for (const [bucketName, bucketConfig] of Object.entries(config.storage?.buckets ?? {})) {
    const rawBucketConfig = bucketConfig as StorageBucketConfig & Record<string, unknown>;
    if (hasOwnKey(rawBucketConfig, 'rules')) {
      throw legacyConfigError(
        `storage.buckets.${bucketName}.rules`,
        `Use storage.buckets.${bucketName}.access instead.`,
      );
    }
    if (hasOwnKey(rawBucketConfig, 'maxFileSize')) {
      throw legacyConfigError(
        `storage.buckets.${bucketName}.maxFileSize`,
        `Validate file.size inside storage.buckets.${bucketName}.access.write instead.`,
      );
    }
    if (hasOwnKey(rawBucketConfig, 'allowedMimeTypes')) {
      throw legacyConfigError(
        `storage.buckets.${bucketName}.allowedMimeTypes`,
        `Validate file.contentType inside storage.buckets.${bucketName}.access.write instead.`,
      );
    }
  }

  if (Object.hasOwn(config, 'rooms')) {
    throw legacyConfigError('rooms', 'Configure one room type with room; use distinct room IDs for instances.');
  }
  if (config.room !== undefined) {
    if (!config.room || typeof config.room !== 'object' || Array.isArray(config.room)) {
      throw new Error('room must be a room configuration object.');
    }
    const roomConfig = config.room;
    const rawRoomConfig = roomConfig as RoomConfig & Record<string, unknown>;
    if (hasOwnKey(rawRoomConfig, 'mode')) {
      throw legacyConfigError(
        `room.mode`,
        'Room mode no longer exists. Remove the field and use handlers/access only.',
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onCreate')) {
      throw legacyConfigError(
        `room.onCreate`,
        `Move it to room.handlers.lifecycle.onCreate.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onJoin')) {
      throw legacyConfigError(
        `room.onJoin`,
        `Move it to room.handlers.lifecycle.onJoin.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onLeave')) {
      throw legacyConfigError(
        `room.onLeave`,
        `Move it to room.handlers.lifecycle.onLeave.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onDestroy')) {
      throw legacyConfigError(
        `room.onDestroy`,
        `Move it to room.handlers.lifecycle.onDestroy.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onAction')) {
      throw legacyConfigError(
        `room.onAction`,
        `Move it to room.handlers.actions.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onTimer')) {
      throw legacyConfigError(
        `room.onTimer`,
        `Move it to room.handlers.timers.`,
      );
    }
  }
}

// ─── Function Definition ───

export type FunctionTriggerType = 'db' | 'http' | 'schedule' | 'auth' | 'storage';

export interface DbTrigger {
  type: 'db';
  /** Table name within the DB block. */
  table: string;
  event: 'insert' | 'update' | 'delete';
}

export interface HttpTrigger {
  type: 'http';
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path?: string;
}

export interface ScheduleTrigger {
  type: 'schedule';
  /** Portable five-field UTC cron; numeric weekdays use 1=Sunday through 7=Saturday. */
  cron: string;
}

export interface AuthTrigger {
  type: 'auth';
  event:
    | 'beforeSignUp'
    | 'afterSignUp'
    | 'beforeSignIn'
    | 'afterSignIn'
    | 'onTokenRefresh'
    | 'beforePasswordReset'
    | 'afterPasswordReset'
    | 'beforeSignOut'
    | 'afterSignOut'
    | 'onDeleteAccount'
    | 'onEmailVerified';
}

export interface StorageTrigger {
  type: 'storage';
  event:
    | 'beforeUpload'
    | 'afterUpload'
    | 'beforeDelete'
    | 'afterDelete'
    | 'beforeDownload'
    | 'onMetadataUpdate';
}

export type FunctionTrigger =
  | DbTrigger
  | HttpTrigger
  | ScheduleTrigger
  | AuthTrigger
  | StorageTrigger;

/** Context object passed to function handlers at runtime. */
export interface FunctionStorageProxy {
  bucket(bucket: string): FunctionStorageProxy;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | string,
    options?: { contentType?: string; customMetadata?: Record<string, string> },
  ): Promise<void>;
  get(key: string): Promise<{
    body: ReadableStream;
    contentType: string;
    size: number;
    etag: string;
    customMetadata: Record<string, string>;
  } | null>;
  delete(key: string): Promise<void>;
  getSignedUrl(key: string, options?: { expiresIn?: number }): Promise<string>;
  getSignedUploadUrl(
    key: string,
    options?: { expiresIn?: number; maxBytes?: number | null },
  ): Promise<{ url: string; expiresAt: string; maxBytes: number | null }>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: Array<{ key: string; size: number; contentType: string }>;
    cursor?: string;
    truncated: boolean;
  }>;
  head(key: string): Promise<{
    key: string;
    size: number;
    contentType: string;
    etag: string;
    customMetadata: Record<string, string>;
  } | null>;
  createMultipartUpload(
    key: string,
    options?: { contentType?: string; customMetadata?: Record<string, string> },
  ): Promise<{ uploadId: string; key: string }>;
  uploadMultipartPart(
    key: string,
    uploadId: string,
    partNumber: number,
    value: ReadableStream | ArrayBuffer | string,
  ): Promise<{ partNumber: number; etag: string }>;
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<{ key: string; size: number; etag: string; contentType: string }>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
}

export interface FunctionServiceKeyContext {
  kid: string;
  tier: 'root' | 'scoped';
  scopes: string[];
}

export type FunctionAuthMode = 'public' | 'user' | 'serviceKey';

export interface FunctionRateLimitConfig {
  requests: number;
  window: string | number;
}

export interface FunctionContext {
  /**
   * Keep background work alive after an HTTP App Function returns. Delegates to
   * the Worker's ExecutionContext.waitUntil().
   */
  waitUntil(promise: Promise<unknown>): void;
  /** The incoming HTTP request (for HTTP-triggered functions). */
  request?: Request;
  /** URL path parameters extracted by the router. */
  params?: Record<string, string>;
  /** Authenticated user info, or null if unauthenticated. */
  auth?: {
    userId?: string;
    id?: string;
    role?: string;
    email?: string;
    isAnonymous?: boolean;
    custom?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  } | null;
  /** Validated Service Key metadata when request passed FlareBase config.serviceKeys validation. */
  serviceKey?: FunctionServiceKeyContext | null;
  /** Environment variables and secrets. */
  env?: Record<string, unknown>;
  /** Admin client surface available in FlareBase runtime. */
  admin?: unknown;
  /** Configured server-side email sender, when an FlareBase email provider is available. */
  email?: {
    /** Whether the configured provider guarantees deduplication for a stable idempotency key. */
    readonly supportsIdempotency: boolean;
    send(options: {
      to: string;
      subject: string;
      html?: string;
      text?: string;
      /** Optional provider request identity. Must be non-empty and at most 256 characters. */
      idempotencyKey?: string;
    }): Promise<{ success: boolean; messageId?: string }>;
  };
  /** Trigger metadata for DB/storage/auth/schedule functions. */
  trigger?: {
    table?: string;
    event?: string;
  };
  /** Event payload for non-HTTP function triggers. */
  data?: unknown;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** Storage trigger file metadata. */
  file?: Record<string, unknown>;
  storage?: FunctionStorageProxy;
  analytics?: unknown;
  pluginConfig?: Record<string, unknown>;
}

export interface FunctionDefinition {
  trigger: FunctionTrigger;
  /**
   * Declarative HTTP access guard:
   * - `'public'` (default): no automatic auth check
   * - `'user'`: requires verified FlareBase user session (`ctx.auth !== null`), returns 401 otherwise
   * - `'serviceKey'`: requires valid `config.serviceKeys` key with `functions:function:<name>:execute` (or root), returns 401/403 otherwise
   */
  auth?: FunctionAuthMode;
  /** Optional per-function rate limit override (bypassed by valid Service Keys). */
  rateLimit?: FunctionRateLimitConfig;
  captcha?: boolean;
  /**
   * Maximum HTTP request-body bytes this function may consume. Defaults to
   * 1 MiB for HTTP functions. Use Storage for large files; raise this only
   * for a route with a deliberately bounded parser.
   */
  maxRequestBodyBytes?: number;
  /**
   * Delegate the Authorization Bearer token entirely to this HTTP function.
   *
   * When enabled, FlareBase does not parse the Bearer token as a user access
   * token and exposes `context.auth` as null. The function must validate the
   * raw token from `context.request` and reject invalid or missing credentials.
   */
  customBearerAuth?: boolean;
  handler: (context: unknown) => Promise<unknown>;
}

/** Increment when the public plugin contract changes incompatibly. */
export const CURRENT_PLUGIN_API_VERSION = 1;

export interface PluginManifest {
  /** Human-readable summary shown in CLI and docs. */
  description?: string;
  /** Canonical docs page for this plugin. */
  docsUrl?: string;
  /** Suggested config object for installation/setup tooling. */
  configTemplate?: Record<string, unknown>;
}

// ─── Plugin Instance (Explicit Import Pattern) ───

/**
 * A plugin instance returned by a plugin factory function.
 *
 * @example
 * ```typescript
 * // In flarebase.config.ts:
 * import { stripePlugin } from '@flarebase/plugin-stripe';
 * export default defineConfig({
 *   plugins: [ stripePlugin({ secretKey: process.env.STRIPE_SECRET_KEY! }) ],
 * });
 * ```
 */
export interface PluginInstance {
  /** Plugin unique name (e.g. '@flarebase/plugin-stripe'). */
  name: string;
  /** Public plugin contract version used for compatibility checks. */
  pluginApiVersion: number;
  /** Plugin release metadata (e.g. '1.0.0'). */
  version?: string;
  /** Manifest metadata used by CLI/docs tooling. */
  manifest?: PluginManifest;
  /** Developer-supplied plugin config (captured by factory closure). */
  config: Record<string, unknown>;
  /** Tables in the primary database, using their declared names. */
  tables?: Record<string, TableConfig>;
  /** Functions in the project's function registry, using their declared names. */
  functions?: Record<string, FunctionDefinition>;
  /** Auth + storage hooks. Event name → handler. */
  hooks?: Partial<
    Record<AuthTrigger['event'] | StorageTrigger['event'], (context: unknown) => Promise<unknown>>
  >;
  /** Optional Admin Dashboard menu contributions merged into config.admin.menu. */
  adminMenu?: AdminMenuItem[];
}

// ─── Helper Functions ───

const VALID_FIELD_TYPES: readonly string[] = [
  'string',
  'text',
  'number',
  'boolean',
  'datetime',
  'json',
];

/** Auto-field names that cannot be type-overridden in user schema. */
const AUTO_FIELD_NAMES: readonly string[] = ['id', 'createdAt', 'updatedAt'];
const AUTO_FIELD_BY_LOWER = new Map(AUTO_FIELD_NAMES.map((name) => [name.toLowerCase(), name]));

/** Provider-maintained columns that must never overlap user data. */
const INTERNAL_FIELD_NAMES: readonly string[] = ['_fts', '_fts_text'];
const INTERNAL_FIELD_NAMES_LOWER = new Set(INTERNAL_FIELD_NAMES.map((name) => name.toLowerCase()));

function validateTableSchemas(tables: Record<string, TableConfig>, label: string): void {
  for (const [tableName, tableConfig] of Object.entries(tables)) {
    for (const ftsField of tableConfig.fts ?? []) {
      if (INTERNAL_FIELD_NAMES_LOWER.has(ftsField.toLowerCase())) {
        throw new Error(
          `${label} table '${tableName}': FTS field '${ftsField}' is reserved for internal search state.`,
        );
      }
    }
    if (!tableConfig.schema) continue;
    for (const [field, def] of Object.entries(tableConfig.schema)) {
      if (INTERNAL_FIELD_NAMES_LOWER.has(field.toLowerCase())) {
        throw new Error(
          `${label} table '${tableName}.${field}': field name '${field}' is reserved for internal search state.`,
        );
      }
      // Auto-fields: only `false` (disable) is allowed, type override is blocked
      const canonicalAuto = AUTO_FIELD_BY_LOWER.get(field.toLowerCase());
      if (canonicalAuto !== undefined) {
        if (field !== canonicalAuto) {
          throw new Error(
            `${label} table '${tableName}.${field}': field name '${field}' conflicts with auto-field '${canonicalAuto}'.`,
          );
        }
        if (def !== false) {
          throw new Error(
            `${label} table '${tableName}.${field}': auto-field '${field}' cannot be type-overridden. ` +
              `Use '${field}: false' to disable it, or omit it to use the default.`,
          );
        }
        continue;
      }
      if (def === false) continue;
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        throw new Error(`${label} table '${tableName}.${field}': field definition must be an object or false.`);
      }
      if (!def.type) {
        throw new Error(`${label} table '${tableName}.${field}': 'type' is required.`);
      }
      if (!VALID_FIELD_TYPES.includes(def.type)) {
        throw new Error(
          `${label} table '${tableName}.${field}': invalid type '${def.type}'. ` +
            `Must be one of: ${VALID_FIELD_TYPES.join(', ')}.`,
        );
      }
    }
  }
}

const SERVICE_KEY_KID_PATTERN = /^[A-Za-z0-9-]+$/;

function validateServiceKeysConfig(serviceKeys: ServiceKeysConfig): void {
  const seenKids = new Set<string>();

  for (const [index, entry] of serviceKeys.keys.entries()) {
    if (!entry.kid || typeof entry.kid !== 'string') {
      throw new Error(`serviceKeys.keys[${index}].kid is required and must be a string.`);
    }

    if (!SERVICE_KEY_KID_PATTERN.test(entry.kid)) {
      throw new Error(
        `serviceKeys.keys[${index}].kid '${entry.kid}' is invalid. ` +
          `Use letters, numbers, and hyphens only. ` +
          `Underscore is reserved by the structured key format 'jb_{kid}_{secret}'.`,
      );
    }

    if (seenKids.has(entry.kid)) {
      throw new Error(`Duplicate Service Key kid '${entry.kid}'. Each serviceKeys.keys entry must be unique.`);
    }
    seenKids.add(entry.kid);

    if (entry.tier !== 'root' && entry.tier !== 'scoped') {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): tier must be 'root' or 'scoped'.`,
      );
    }

    if (entry.tier === 'scoped' && !Array.isArray(entry.scopes)) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): scoped Service Key requires a scopes array.`,
      );
    }
    if (entry.scopes !== undefined) {
      if (!Array.isArray(entry.scopes) || entry.scopes.some((scope) => typeof scope !== 'string' || scope.trim().length === 0)) {
        throw new Error(
          `serviceKeys.keys[${index}] (${entry.kid}): scopes must be an array of non-empty strings.`,
        );
      }
    }

    if (entry.scopes?.some((scope) => typeof scope === 'string' && (scope === 'd1' || scope.startsWith('d1:')))) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): standalone D1 scopes were removed. Use table scopes for database access.`,
      );
    }
    if (entry.scopes?.some((scope) => typeof scope === 'string' && (scope === 'sql' || scope.startsWith('sql:')))) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): application SQL scopes were removed. Use table scopes for database access.`,
      );
    }

    if (entry.secretSource !== 'dashboard' && entry.secretSource !== 'inline') {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): secretSource must be 'dashboard' or 'inline'.`,
      );
    }

    if (entry.secretSource === 'dashboard' && (!entry.secretRef || typeof entry.secretRef !== 'string')) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): secretSource 'dashboard' requires a non-empty secretRef.`,
      );
    }

    if (entry.secretSource === 'inline' && (!entry.inlineSecret || typeof entry.inlineSecret !== 'string')) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): secretSource 'inline' requires a non-empty inlineSecret.`,
      );
    }

    if (entry.constraints !== undefined) {
      if (!entry.constraints || typeof entry.constraints !== 'object' || Array.isArray(entry.constraints)) {
        throw new Error(
          `serviceKeys.keys[${index}] (${entry.kid}): constraints must be a plain object.`,
        );
      }
      const { expiresAt, env, ipCidr, ...unsupported } = entry.constraints as Record<string, unknown>;
      const unsupportedKeys = Object.keys(unsupported);
      if (unsupportedKeys.length > 0) {
        throw new Error(
          `serviceKeys.keys[${index}] (${entry.kid}): unsupported constraint(s): ${unsupportedKeys.join(', ')}.`,
        );
      }
      if (expiresAt !== undefined) {
        if (typeof expiresAt !== 'string' || !expiresAt.trim() || !Number.isFinite(new Date(expiresAt).getTime())) {
          throw new Error(
            `serviceKeys.keys[${index}] (${entry.kid}): constraints.expiresAt must be a valid date string.`,
          );
        }
      }
      if (env !== undefined) {
        if (!Array.isArray(env) || env.length === 0 || env.some((v) => typeof v !== 'string' || !v.trim())) {
          throw new Error(
            `serviceKeys.keys[${index}] (${entry.kid}): constraints.env must be a non-empty array of strings.`,
          );
        }
      }
      if (ipCidr !== undefined) {
        if (!Array.isArray(ipCidr) || ipCidr.length === 0 || ipCidr.some((v) => typeof v !== 'string' || !/^[^/\s]+\/\d+$/.test(v.trim()))) {
          throw new Error(
            `serviceKeys.keys[${index}] (${entry.kid}): constraints.ipCidr must be a non-empty array of CIDR strings.`,
          );
        }
      }
    }
  }
}

function validateCloudflareConfig(cloudflare: CloudflareConfig): void {
  if (cloudflare.extraCrons === undefined) return;
  if (!Array.isArray(cloudflare.extraCrons)) {
    throw new Error('cloudflare.extraCrons must be an array of cron strings.');
  }

  for (const [index, cron] of cloudflare.extraCrons.entries()) {
    if (typeof cron !== 'string' || cron.trim().length === 0) {
      throw new Error(`cloudflare.extraCrons[${index}] must be a non-empty cron string.`);
    }
    try {
      normalizeCronExpression(cron);
    } catch (error) {
      throw new Error(
        `cloudflare.extraCrons[${index}] is not a portable FlareBase cron: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

export function defineConfig(config: FlareBaseConfig): FlareBaseConfig {
  config = materializeConfig(config);

  if (config.frontend !== undefined) {
    if (!config.frontend || typeof config.frontend !== 'object' || Array.isArray(config.frontend)) {
      throw new Error('frontend must be an object.');
    }
    if (typeof config.frontend.directory !== 'string' || config.frontend.directory.trim().length === 0) {
      throw new Error('frontend.directory must be a non-empty string.');
    }
    if (config.frontend.mountPath !== undefined) {
      validateFrontendMountPath(config.frontend.mountPath);
    }
    if (config.frontend.spaFallback !== undefined && typeof config.frontend.spaFallback !== 'boolean') {
      throw new Error('frontend.spaFallback must be a boolean.');
    }
    if (config.frontend.headers !== undefined) {
      if (!config.frontend.headers || typeof config.frontend.headers !== 'object' || Array.isArray(config.frontend.headers)) {
        throw new Error('frontend.headers must be an object of string values.');
      }
      const forbiddenHeaders = new Set(['content-length', 'set-cookie', 'transfer-encoding']);
      for (const [name, value] of Object.entries(config.frontend.headers)) {
        if (!name.trim() || typeof value !== 'string') {
          throw new Error('frontend.headers must contain non-empty names and string values.');
        }
        if (forbiddenHeaders.has(name.toLowerCase())) {
          throw new Error(`frontend.headers cannot override ${name}.`);
        }
        try {
          new Headers([[name, value]]);
        } catch {
          throw new Error(`frontend.headers contains an invalid header: ${name}.`);
        }
      }
    }
  }

  validateAdminConfig(config);

  if (config.homepage !== undefined && typeof config.homepage !== 'function') {
    if (!config.homepage || typeof config.homepage !== 'object' || Array.isArray(config.homepage)) {
      throw new Error('homepage must be an object or handler function.');
    }
    const modes = ['html', 'text', 'json', 'redirect', 'handler'].filter(
      (key) => (config.homepage as Record<string, unknown>)[key] !== undefined,
    );
    if (modes.length !== 1) {
      throw new Error('homepage must specify exactly one of html, text, json, redirect, or handler.');
    }
    if (config.homepage.html !== undefined && typeof config.homepage.html !== 'string') {
      throw new Error('homepage.html must be a string.');
    }
    if (config.homepage.text !== undefined && typeof config.homepage.text !== 'string') {
      throw new Error('homepage.text must be a string.');
    }
    if (
      config.homepage.json !== undefined
      && (!config.homepage.json || typeof config.homepage.json !== 'object' || Array.isArray(config.homepage.json))
    ) {
      throw new Error('homepage.json must be an object.');
    }
    if (config.homepage.redirect !== undefined) {
      validateAdminSafeUrl(config.homepage.redirect, 'homepage.redirect');
    }
    if (config.homepage.handler !== undefined && typeof config.homepage.handler !== 'function') {
      throw new Error('homepage.handler must be a function.');
    }
    if (config.homepage.status !== undefined) {
      const status = config.homepage.status;
      if (config.homepage.redirect !== undefined) {
        if (!Number.isInteger(status) || status < 300 || status > 399) {
          throw new Error('homepage.status must be a 3xx integer when redirect is set.');
        }
      } else if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('homepage.status must be an integer between 100 and 599.');
      }
    }
    if (config.homepage.headers !== undefined) {
      if (!config.homepage.headers || typeof config.homepage.headers !== 'object' || Array.isArray(config.homepage.headers)) {
        throw new Error('homepage.headers must be an object of string values.');
      }
      const forbiddenHeaders = new Set(['content-length', 'transfer-encoding']);
      for (const [name, value] of Object.entries(config.homepage.headers)) {
        if (!name.trim() || typeof value !== 'string') {
          throw new Error('homepage.headers must contain non-empty names and string values.');
        }
        if (forbiddenHeaders.has(name.toLowerCase())) {
          throw new Error(`homepage.headers cannot override ${name}.`);
        }
        try {
          new Headers([[name, value]]);
        } catch {
          throw new Error(`homepage.headers contains an invalid header: ${name}.`);
        }
      }
    }
  }

  if (config.serviceKeys?.keys !== undefined) {
    if (!Array.isArray(config.serviceKeys.keys)) {
      throw new Error('serviceKeys.keys must be an array.');
    }
    validateServiceKeysConfig(config.serviceKeys);
  }
  if (config.cloudflare) {
    validateCloudflareConfig(config.cloudflare);
  }

  if (config.captcha !== undefined && typeof config.captcha !== 'boolean') {
    if (!config.captcha || typeof config.captcha !== 'object' || Array.isArray(config.captcha)) {
      throw new Error('captcha must be a boolean or an object.');
    }
    if (typeof config.captcha.siteKey !== 'string' || config.captcha.siteKey.trim().length === 0) {
      throw new Error('captcha.siteKey must be a non-empty string.');
    }
    if (
      config.captcha.secretKey !== undefined
      && (typeof config.captcha.secretKey !== 'string' || config.captcha.secretKey.trim().length === 0)
    ) {
      throw new Error('captcha.secretKey must be a non-empty string when provided.');
    }
    if (config.captcha.hostnames !== undefined) {
      if (
        !Array.isArray(config.captcha.hostnames)
        || config.captcha.hostnames.length === 0
        || config.captcha.hostnames.length > 10
        || config.captcha.hostnames.some(
          (hostname) => typeof hostname !== 'string' || normalizeCaptchaHostname(hostname) === null,
        )
      ) {
        throw new Error('captcha.hostnames must contain 1-10 exact hostnames without schemes, ports, paths, or wildcards.');
      }
    }
    if (
      config.captcha.failMode !== undefined
      && !['open', 'closed'].includes(config.captcha.failMode)
    ) {
      throw new Error("captcha.failMode must be 'open' or 'closed'.");
    }
    if (
      config.captcha.siteverifyTimeout !== undefined
      && (
        !Number.isInteger(config.captcha.siteverifyTimeout)
        || config.captcha.siteverifyTimeout < 250
        || config.captcha.siteverifyTimeout > 30_000
      )
    ) {
      throw new Error('captcha.siteverifyTimeout must be an integer between 250 and 30000 milliseconds.');
    }
  }
  if (config.captcha) {
    const captchaHostnames = resolveCaptchaHostnames(config);
    if (captchaHostnames.length > 10) {
      throw new Error('captcha resolves to more than 10 exact hostnames, which Turnstile does not support.');
    }
    if (config.release === true && captchaHostnames.length === 0) {
      throw new Error(
        'Release CAPTCHA requires at least one exact hostname via captcha.hostnames, '
        + 'baseUrl, CORS origins, auth redirects, or passkey origins.',
      );
    }
    if (
      config.release === true
      && typeof config.captcha === 'object'
      && config.captcha.failMode === 'open'
    ) {
      throw new Error('Release CAPTCHA cannot use failMode: open. Use failMode: closed or omit it.');
    }
    if (
      config.release === true
      && typeof config.captcha === 'object'
      && config.captcha.secretKey !== undefined
    ) {
      throw new Error(
        'Release CAPTCHA cannot embed captcha.secretKey in config. '
        + 'Provide TURNSTILE_SECRET as a runtime/Workers secret instead.',
      );
    }
  }

  const authCookie = config.auth?.session?.cookie;
  if (authCookie !== undefined) {
    if (!authCookie || typeof authCookie !== 'object' || Array.isArray(authCookie)) {
      throw new Error('auth.session.cookie must be an object.');
    }
    if (typeof authCookie.enabled !== 'boolean') {
      throw new Error('auth.session.cookie.enabled must be a boolean.');
    }
    if (authCookie.name !== undefined) {
      if (
        typeof authCookie.name !== 'string'
        || authCookie.name.length === 0
        || authCookie.name.length > 64
        || !/^[A-Za-z0-9._-]+$/.test(authCookie.name)
        || authCookie.name.startsWith('__Secure-')
        || authCookie.name.startsWith('__Host-')
        || authCookie.name === 'flarebase-admin-refresh'
      ) {
        throw new Error(
          'auth.session.cookie.name must be a 1-64 character cookie-safe base name without a reserved prefix or the reserved admin cookie name.',
        );
      }
    }
    if (authCookie.legacyNames !== undefined) {
      if (!Array.isArray(authCookie.legacyNames) || authCookie.legacyNames.length > 16) {
        throw new Error(
          'auth.session.cookie.legacyNames must be an array of at most 16 cookie-safe base names.',
        );
      }
      const names = new Set<string>();
      for (const name of authCookie.legacyNames) {
        if (
          typeof name !== 'string'
          || name.length === 0
          || name.length > 64
          || !/^[A-Za-z0-9._-]+$/.test(name)
          || name.startsWith('__Secure-')
          || name.startsWith('__Host-')
          || name === 'flarebase-admin-refresh'
        ) {
          throw new Error(
            'auth.session.cookie.legacyNames must contain only 1-64 character cookie-safe base names without a reserved prefix or the reserved admin cookie name.',
          );
        }
        if (name === (authCookie.name ?? 'flarebase-refresh')) {
          throw new Error('auth.session.cookie.legacyNames must not contain the current cookie name.');
        }
        if (names.has(name)) {
          throw new Error('auth.session.cookie.legacyNames must not contain duplicates.');
        }
        names.add(name);
      }
    }
    if (
      authCookie.sameSite !== undefined
      && !['strict', 'lax', 'none'].includes(authCookie.sameSite)
    ) {
      throw new Error("auth.session.cookie.sameSite must be 'strict', 'lax', or 'none'.");
    }
  }

  validateTableSchemas(resolveDatabaseTables(config), 'database');

  // ─── Room Config Validation ───
  const room = config.room;
  if (room) {
    const def = room;
    if (def.maxPlayers !== undefined && (!Number.isFinite(def.maxPlayers) || def.maxPlayers < 1 || def.maxPlayers > 32768)) {
      throw new Error(`room: maxPlayers must be between 1 and 32768.`);
    }
    if (def.maxStateSize !== undefined && (!Number.isFinite(def.maxStateSize) || def.maxStateSize < 1024)) {
      throw new Error(`room: maxStateSize must be at least 1024 bytes (1KB).`);
    }
    if (def.reconnectTimeout !== undefined && (!Number.isFinite(def.reconnectTimeout) || def.reconnectTimeout < 0)) {
      throw new Error(`room: reconnectTimeout must be non-negative.`);
    }
    if (def.stateSaveInterval !== undefined && (!Number.isFinite(def.stateSaveInterval) || def.stateSaveInterval < 0)) {
      throw new Error(`room: stateSaveInterval must be non-negative.`);
    }
    if (def.stateTTL !== undefined && (!Number.isFinite(def.stateTTL) || def.stateTTL < 0)) {
      throw new Error(`room: stateTTL must be non-negative.`);
    }
    if (def.rateLimit !== undefined) {
      if (!def.rateLimit || typeof def.rateLimit !== 'object' || Array.isArray(def.rateLimit)) {
        throw new Error(`room: rateLimit must be an object.`);
      }
      if (!Number.isFinite(def.rateLimit.actions) || def.rateLimit.actions < 1) {
        throw new Error(`room: rateLimit.actions must be at least 1.`);
      }
      if (def.rateLimit.signals !== undefined && (!Number.isFinite(def.rateLimit.signals) || def.rateLimit.signals < 1)) {
        throw new Error(`room: rateLimit.signals must be at least 1.`);
      }
      if (def.rateLimit.admin !== undefined && (!Number.isFinite(def.rateLimit.admin) || def.rateLimit.admin < 1)) {
        throw new Error(`room: rateLimit.admin must be at least 1.`);
      }
    }
    const timers = getRoomTimerHandlers(def);
    if (timers !== undefined) {
      if (typeof timers !== 'object' || timers === null || Array.isArray(timers)) {
        throw new Error(
          `room: timers must be an object of named handlers.`,
        );
      }
      for (const timerName of Object.keys(timers)) {
        if (typeof timers[timerName] !== 'function') {
          throw new Error(
            `room: timers['${timerName}'] must be a function.`,
          );
        }
      }
    }
    const actions = getRoomActionHandlers(def);
    if (actions !== undefined) {
      if (typeof actions !== 'object' || actions === null || Array.isArray(actions)) {
        throw new Error(
          `room: actions must be an object of named handlers.`,
        );
      }
      for (const actionName of Object.keys(actions)) {
        if (typeof actions[actionName] !== 'function') {
          throw new Error(
            `room: actions['${actionName}'] must be a function.`,
          );
        }
      }
    }
  }

  validateActorsConfig(config, { allowStrippedFunctions: false });

  Object.defineProperty(config, MATERIALIZED_CONFIG, {
    value: true,
    enumerable: false,
    configurable: false,
  });

  return config;
}

/**
 * Define an inline keyed stateful Actor registered under `config.actors`.
 */
export function defineActor<
  TMemory extends Record<string, unknown> = Record<string, unknown>,
>(definition: ActorDefinition<TMemory>): ActorDefinition<TMemory> {
  return definition;
}

/**
 * Define an App Function.
 *
 * @example
 * // Full definition (DB trigger, schedule, auth hook, or HTTP with explicit trigger)
 * export default defineFunction({
 *   trigger: { type: 'db', table: 'posts', event: 'insert' },
 *   handler: async ({ data, admin }) => { ... },
 * });
 *
 * // Method-export style (HTTP functions — trigger auto-inferred from export name)
 * export const GET = defineFunction(async ({ params, admin }) => { ... });
 * export const POST = defineFunction(async ({ params, auth, admin }) => { ... });
 */
export function defineFunction(definition: FunctionDefinition): FunctionDefinition;
export function defineFunction(
  definition: Omit<FunctionDefinition, 'trigger'> & { trigger?: FunctionTrigger },
): FunctionDefinition;
export function defineFunction(handler: (context: unknown) => Promise<unknown>): FunctionDefinition;
export function defineFunction(
  defOrHandler:
    | FunctionDefinition
    | (Omit<FunctionDefinition, 'trigger'> & { trigger?: FunctionTrigger })
    | ((context: unknown) => Promise<unknown>),
): FunctionDefinition {
  if (typeof defOrHandler === 'function') {
    // Method-export form: trigger filled by CLI registry generator (wrapMethodExport)
    return { trigger: { type: 'http' } as HttpTrigger, handler: defOrHandler };
  }
  if (!defOrHandler.trigger) {
    return { ...defOrHandler, trigger: { type: 'http' } as HttpTrigger };
  }
  return defOrHandler as FunctionDefinition;
}
