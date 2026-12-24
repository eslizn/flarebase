import type { WorkerBackground } from '../../lib/cloudflare/runtime-types.js';
import { getInternalKv, getEmailSender } from '../../lib/worker-bindings.js';
import type { Env } from '../../types.js';
import { FlareBaseError, getAuthHandlers } from '@flarebase/shared';
import type {
  AuthTrigger, EmailConfig, EmailTemplateOverrides, EmailSubjectOverrides,
  EmailOtpConfig, MagicLinkConfig, MailType, MailHookCtx, MfaConfig,
  PasskeysConfig, PasswordPolicyConfig, SmsConfig, SmsHookCtx, SmsType,
} from '@flarebase/shared';
import type { AuthContext } from '../../middleware/auth.js';
import { resolveRootServiceKey } from '../../lib/service-key.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { buildEmailActionUrl } from '../../lib/auth-redirect.js';
import { hashAuthSecret, hashOtpSecret, verifyOtpSecret } from '@flarebase/shared/auth-secrets';
import { signRefreshToken, parseDuration } from '../../lib/jwt.js';
import { getUserSecret, getRefreshTokenTTL, generateAccessToken } from '../../lib/auth-session-issuer.js';
import { verifyPassword } from '../../lib/password.js';
import type { EmailSender } from '../../lib/cloudflare/email-types.js';
import { getTrustedClientIp } from '../../lib/client-ip.js';
import type { SmsProvider } from '../../lib/sms-provider.js';
import { renderPasswordReset } from '../../lib/email-templates.js';
import { getDefaultSubject } from '../../lib/email-translations.js';
import { encryptSecret, decryptSecret } from '../../lib/totp.js';
import { getFunctionsByTrigger, buildFunctionContext } from '../../lib/functions.js';
import * as authView from '../../lib/auth-view.js';
import { resolveAuthDb, type AuthDb } from '../../lib/auth-db.js';
import { queuePublicUserProjectionSync, syncPublicUserProjection } from '../../lib/public-user-profile.js';

/** Resolve AuthDb from Hono context or raw env. Defaults to D1 (DB binding). */
export function getAuthDb(c: { env: Env }): AuthDb {
  return resolveAuthDb(c.env as unknown as Record<string, unknown>);
}

/** Resolve AuthDb from raw env object. */
export function envAuthDb(env: Env): AuthDb {
  return resolveAuthDb(env as unknown as Record<string, unknown>);
}

// ─── Helpers ───

export function requireAuth(auth: AuthContext | null): string {
  if (!auth) {
    throw new FlareBaseError(401, 'Authentication required.', undefined, 'unauthenticated');
  }
  return auth.id;
}

export function isEmailProviderName(value: unknown): value is EmailConfig['provider'] {
  return value === 'resend' || value === 'sendgrid' || value === 'mailgun' || value === 'ses' || value === 'cloudflare';
}

export function getEmailConfig(env: Env): EmailConfig | undefined {
  const config = parseConfig(env);
  const configured = (config as Record<string, unknown> | null)?.email as EmailConfig | undefined;
  const runtimeEnv = env as unknown as Record<string, unknown>;

  const provider = configured?.provider
    ?? (isEmailProviderName(runtimeEnv.FLAREBASE_EMAIL_PROVIDER) ? runtimeEnv.FLAREBASE_EMAIL_PROVIDER : undefined);
  const apiKey = configured?.apiKey
    ?? (typeof runtimeEnv.FLAREBASE_EMAIL_API_KEY === 'string' ? runtimeEnv.FLAREBASE_EMAIL_API_KEY : undefined)
    ?? (typeof runtimeEnv.FLAREBASE_EMAIL_CLOUDFLARE_API_TOKEN === 'string' ? runtimeEnv.FLAREBASE_EMAIL_CLOUDFLARE_API_TOKEN : undefined);
  const from = configured?.from
    ?? (typeof runtimeEnv.FLAREBASE_EMAIL_FROM === 'string' ? runtimeEnv.FLAREBASE_EMAIL_FROM : undefined);
  const cloudflareAccountId = configured?.accountId
    ?? (typeof runtimeEnv.FLAREBASE_EMAIL_CLOUDFLARE_ACCOUNT_ID === 'string' ? runtimeEnv.FLAREBASE_EMAIL_CLOUDFLARE_ACCOUNT_ID : undefined);
  const cloudflareBinding = configured?.binding
    ?? (typeof runtimeEnv.FLAREBASE_EMAIL_CLOUDFLARE_BINDING === 'string' ? runtimeEnv.FLAREBASE_EMAIL_CLOUDFLARE_BINDING : undefined);

  if (!provider || !from || (provider !== 'cloudflare' && !apiKey)) {
    return configured;
  }

  return {
    provider,
    from,
    ...(apiKey ? { apiKey } : {}),
    domain: configured?.domain
      ?? (typeof runtimeEnv.FLAREBASE_EMAIL_MAILGUN_DOMAIN === 'string' ? runtimeEnv.FLAREBASE_EMAIL_MAILGUN_DOMAIN : undefined),
    region: configured?.region
      ?? (typeof runtimeEnv.FLAREBASE_EMAIL_SES_REGION === 'string' ? runtimeEnv.FLAREBASE_EMAIL_SES_REGION : undefined),
    accountId: cloudflareAccountId,
    binding: cloudflareBinding,
    appName: configured?.appName ?? 'FlareBase Local Auth Harness',
    defaultLocale: configured?.defaultLocale,
    verifyUrl: configured?.verifyUrl
      ?? (typeof runtimeEnv.FLAREBASE_APP_WEB_VERIFY_EMAIL_URL === 'string' ? runtimeEnv.FLAREBASE_APP_WEB_VERIFY_EMAIL_URL : undefined),
    resetUrl: configured?.resetUrl
      ?? (typeof runtimeEnv.FLAREBASE_APP_WEB_RESET_PASSWORD_URL === 'string' ? runtimeEnv.FLAREBASE_APP_WEB_RESET_PASSWORD_URL : undefined),
    magicLinkUrl: configured?.magicLinkUrl
      ?? (typeof runtimeEnv.FLAREBASE_APP_WEB_MAGIC_LINK_URL === 'string' ? runtimeEnv.FLAREBASE_APP_WEB_MAGIC_LINK_URL : undefined),
    emailChangeUrl: configured?.emailChangeUrl
      ?? (typeof runtimeEnv.FLAREBASE_APP_WEB_CHANGE_EMAIL_URL === 'string' ? runtimeEnv.FLAREBASE_APP_WEB_CHANGE_EMAIL_URL : undefined),
    templates: configured?.templates,
    subjects: configured?.subjects,
  };
}

export function getAppName(env: Env): string {
  return getEmailConfig(env)?.appName ?? 'FlareBase';
}

/**
 * Parse Accept-Language header to extract primary language code.
 * "ko-KR,ko;q=0.9,en-US;q=0.8" → "ko"
 */
export function parseAcceptLanguage(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const first = header.split(',')[0]?.trim().split(';')[0]?.trim();
  return first?.split('-')[0] || undefined;
}

/**
 * Resolve locale for email sending.
 * Priority: user's stored locale > Accept-Language header > app default locale > 'en'
 */
export function resolveEmailLocale(env: Env, userLocale?: string | null, acceptLang?: string): string {
  if (userLocale && userLocale !== 'en') return userLocale;
  if (userLocale === 'en') return 'en';
  if (acceptLang) return acceptLang;
  return getEmailConfig(env)?.defaultLocale ?? 'en';
}

export function getEmailTemplates(env: Env): EmailTemplateOverrides | undefined {
  return getEmailConfig(env)?.templates;
}

/**
 * Resolve LocalizedString to a plain string.
 * LocalizedString = string | Record<string, string>.
 * When locale is provided, tries: exact locale → base language → 'en' → first available.
 */
export function resolveLocalizedString(val: undefined, locale?: string): undefined;
export function resolveLocalizedString(val: string | Record<string, string>, locale?: string): string;
export function resolveLocalizedString(val: string | Record<string, string> | undefined, locale?: string): string | undefined;
export function resolveLocalizedString(val: string | Record<string, string> | undefined, locale?: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val === 'string') return val;
  if (locale) {
    const base = locale.split('-')[0];
    const resolved = val[locale] ?? val[base] ?? val.en ?? Object.values(val)[0];
    return resolved || undefined;
  }
  return val.en || Object.values(val)[0] || undefined;
}

export function getEmailSubjects(env: Env): EmailSubjectOverrides | undefined {
  return getEmailConfig(env)?.subjects;
}

export function resolveSubject(env: Env, type: keyof EmailSubjectOverrides, defaultSubject: string, locale?: string): string {
  const custom = getEmailSubjects(env)?.[type];
  if (!custom) return defaultSubject;
  // LocalizedString can be string or Record<string, string>
  let subjectStr: string;
  if (typeof custom === 'string') {
    subjectStr = custom;
  } else if (locale) {
    const base = locale.split('-')[0];
    subjectStr = custom[locale] ?? custom[base] ?? custom.en ?? Object.values(custom)[0] ?? defaultSubject;
  } else {
    subjectStr = custom.en || Object.values(custom)[0] || defaultSubject;
  }
  return subjectStr.replace(/\{\{appName\}\}/g, getAppName(env));
}

export function getMagicLinkConfig(env: Env): MagicLinkConfig | undefined {
  const config = parseConfig(env);
  return config?.auth?.magicLink;
}

export function getEmailOtpConfig(env: Env): EmailOtpConfig | undefined {
  const config = parseConfig(env);
  return config?.auth?.emailOtp;
}

export function getSmsConfig(env: Env): SmsConfig | undefined {
  const config = parseConfig(env);
  return (config as Record<string, unknown> | null)?.sms as SmsConfig | undefined;
}

export function getMfaConfig(env: Env): MfaConfig | undefined {
  const config = parseConfig(env);
  return config?.auth?.mfa;
}

export function getPasswordPolicyConfig(env: Env): PasswordPolicyConfig | undefined {
  const config = parseConfig(env);
  return config?.auth?.passwordPolicy;
}

export function getPasskeysConfig(env: Env): PasskeysConfig | undefined {
  const config = parseConfig(env);
  return config?.auth?.passkeys;
}

export function requireWebAuthnBase64Url(
  value: unknown,
  field: string,
  minLength: number,
  maxLength: number,
): string {
  if (
    typeof value !== 'string'
    || value.length < minLength
    || value.length > maxLength
    || !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new FlareBaseError(400, `${field} must be a valid base64url string.`, undefined, 'invalid-input');
  }
  return value;
}

export type OAuthIdentityRecord = {
  id: string;
  provider: string;
  providerUserId: string;
  createdAt: string;
};

export async function getIdentityState(env: Env, db: AuthDb, userId: string): Promise<{
  user: Record<string, unknown>;
  oauthAccounts: OAuthIdentityRecord[];
  passkeyCount: number;
  summary: {
    total: number;
    hasPassword: boolean;
    hasMagicLink: boolean;
    hasEmailOtp: boolean;
    hasPhone: boolean;
    passkeyCount: number;
    oauthCount: number;
  };
}> {
  const user = await db.getUserById(userId);
  if (!user) {
    throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
  }

  const oauthAccounts = (await db.listOAuthAccounts(userId)).map((row) => ({
    id: String(row.id),
    provider: String(row.provider),
    providerUserId: String(row.providerUserId),
    createdAt: String(row.createdAt),
  }));

  const passkeyCount = getPasskeysConfig(env)?.enabled
    ? (await db.listWebAuthnCredentials(userId)).length
    : 0;

  const hasPassword =
    parseConfig(env)?.auth?.emailAuth !== false
    && typeof user.passwordHash === 'string'
    && user.passwordHash.length > 0;
  const hasMagicLink =
    typeof user.email === 'string'
    && user.email.length > 0
    && !!getMagicLinkConfig(env)?.enabled;
  const hasEmailOtp =
    typeof user.email === 'string'
    && user.email.length > 0
    && !!getEmailOtpConfig(env)?.enabled;
  const hasPhone =
    !!parseConfig(env)?.auth?.phoneAuth
    && typeof user.phone === 'string'
    && user.phone.length > 0
    && Number(user.phoneVerified) === 1;

  const total =
    Number(hasPassword)
    + Number(hasMagicLink)
    + Number(hasEmailOtp)
    + Number(hasPhone)
    + passkeyCount
    + oauthAccounts.length;

  return {
    user,
    oauthAccounts,
    passkeyCount,
    summary: {
      total,
      hasPassword,
      hasMagicLink,
      hasEmailOtp,
      hasPhone,
      passkeyCount,
      oauthCount: oauthAccounts.length,
    },
  };
}

export async function issueMfaTicket(db: AuthDb, userId: string): Promise<string> {
  const ticket = crypto.randomUUID();
  await db.issueAuthChallenge({
    kind: 'mfa-ticket',
    lookupKey: ticket,
    userId,
    ttlSeconds: 300,
    maxAttempts: 5,
  });
  return ticket;
}

export async function healEmailIndexFromCanonicalUser(
  db: AuthDb,
  email: string,
): Promise<{ userId: string; shardId: number } | null> {
  const user = await db.getUserByEmail(email);
  if (!user || typeof user.id !== 'string') return null;
  if (!Number(user.verified) && !user.passwordHash) {
    return null;
  }
  try {
    const reservationId = await db.registerEmailPending(email, user.id);
    await db.confirmEmail(email, user.id, reservationId);
  } catch (error) {
    if ((error as Error).message !== 'EMAIL_ALREADY_REGISTERED') return null;
  }
  const repaired = await db.lookupEmail(email);
  return repaired?.userId === user.id ? repaired : null;
}

export async function healPhoneIndexFromCanonicalUser(
  db: AuthDb,
  phone: string,
): Promise<{ userId: string; shardId: number } | null> {
  const users = await db.listCanonicalUserIdsByPhone(phone);
  if (users.length !== 1) return null;
  const userId = users[0].id;
  try {
    const reservationId = await db.registerPhonePending(phone, userId);
    await db.confirmPhone(phone, userId, reservationId);
  } catch (error) {
    if ((error as Error).message !== 'PHONE_ALREADY_REGISTERED') return null;
  }
  const repaired = await db.lookupPhone(phone);
  return repaired?.userId === userId ? repaired : null;
}

export function generateOTP(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1000000).padStart(6, '0');
}

export const PHONE_LINK_COMPLETION_TTL_MS = 5 * 60 * 1000;
export const EMAIL_LINK_COMPLETION_TTL_MS = 5 * 60 * 1000;

export interface PhoneLinkUpgradeCompletionPayload {
  version: 1;
  userId: string;
  phone: string;
  sessionId: string;
  accessToken: string;
  refreshToken: string;
}

export interface RecoveredPhoneLinkUpgrade {
  user: Record<string, unknown>;
  accessToken: string;
  refreshToken: string;
  sessionId: string;
}

export interface EmailLinkUpgradeCompletionPayload {
  version: 1;
  userId: string;
  initiatingSessionId: string;
  email: string;
  sessionId: string;
  accessToken: string;
  refreshToken: string;
}

export interface RecoveredEmailLinkUpgrade {
  user: Record<string, unknown>;
  accessToken: string;
  refreshToken: string;
  sessionId: string;
}

export function phoneLinkCompletionEncryptionKey(secret: string): string {
  return `${secret}\u0000flarebase-phone-link-completion-v1`;
}

export function emailLinkCompletionEncryptionKey(secret: string): string {
  return `${secret}\u0000flarebase-email-link-completion-v1`;
}

export async function derivePhoneLinkCompletionIds(
  userId: string,
  challengeKey: string,
): Promise<{ sessionId: string; reservationId: string }> {
  // The challenge key is already collision-resistant. Deriving identifiers
  // without the rotating JWT secret keeps concurrent workers on either side
  // of a key rotation converged on the same authoritative session.
  const digest = (await hashAuthSecret(
    `phone-link-completion\u0000${userId}\u0000${challengeKey}`,
  )).slice('sha256:'.length);
  return {
    sessionId: `phone-link-${digest}`,
    reservationId: `phone-link-reservation-${digest}`,
  };
}

export async function deriveEmailLinkCompletionIds(
  userId: string,
  email: string,
): Promise<{ sessionId: string; reservationId: string }> {
  const digest = (await hashAuthSecret(
    `email-link-completion\u0000${userId}\u0000${email}`,
  )).slice('sha256:'.length);
  return {
    sessionId: `email-link-${digest}`,
    reservationId: `email-link-reservation-${digest}`,
  };
}

export function emailLinkPasswordProofInput(
  userId: string,
  initiatingSessionId: string,
  email: string,
  password: string,
): string {
  // JSON framing prevents delimiter ambiguity without persisting this value.
  return JSON.stringify([
    'email-link-completion-v1',
    userId,
    initiatingSessionId,
    email,
    password,
  ]);
}

export async function createEmailLinkPasswordProof(
  env: Env,
  userId: string,
  initiatingSessionId: string,
  email: string,
  password: string,
): Promise<string> {
  return hashOtpSecret(
    emailLinkPasswordProofInput(userId, initiatingSessionId, email, password),
    getUserSecret(env),
  );
}

export async function verifyEmailLinkPasswordProof(
  env: Env,
  userId: string,
  initiatingSessionId: string,
  email: string,
  password: string,
  passwordProof: string,
): Promise<boolean> {
  const proofInput = emailLinkPasswordProofInput(
    userId,
    initiatingSessionId,
    email,
    password,
  );
  const secrets = Array.from(new Set(
    [env.JWT_USER_SECRET, env.JWT_USER_SECRET_OLD]
      .filter((value): value is string => typeof value === 'string' && value.length > 0),
  ));
  for (const secret of secrets) {
    if (await verifyOtpSecret(proofInput, passwordProof, secret)) return true;
  }
  return false;
}

export async function decryptPhoneLinkCompletion(
  env: Env,
  ciphertext: string,
): Promise<PhoneLinkUpgradeCompletionPayload> {
  const secrets = [env.JWT_USER_SECRET, env.JWT_USER_SECRET_OLD]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      const raw = await decryptSecret(ciphertext, phoneLinkCompletionEncryptionKey(secret));
      const parsed = JSON.parse(raw) as Partial<PhoneLinkUpgradeCompletionPayload>;
      if (
        parsed.version === 1 &&
        typeof parsed.userId === 'string' &&
        typeof parsed.phone === 'string' &&
        typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0 &&
        typeof parsed.accessToken === 'string' && parsed.accessToken.length > 0 &&
        typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0
      ) {
        return parsed as PhoneLinkUpgradeCompletionPayload;
      }
      lastError = new Error('Invalid phone-link completion payload.');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('Phone-link completion key is unavailable.');
}

export async function decryptEmailLinkCompletion(
  env: Env,
  ciphertext: string,
): Promise<EmailLinkUpgradeCompletionPayload> {
  const secrets = [env.JWT_USER_SECRET, env.JWT_USER_SECRET_OLD]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      const raw = await decryptSecret(ciphertext, emailLinkCompletionEncryptionKey(secret));
      const parsed = JSON.parse(raw) as Partial<EmailLinkUpgradeCompletionPayload>;
      if (
        parsed.version === 1 &&
        typeof parsed.userId === 'string' &&
        typeof parsed.initiatingSessionId === 'string' && parsed.initiatingSessionId.length > 0 &&
        typeof parsed.email === 'string' &&
        typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0 &&
        typeof parsed.accessToken === 'string' && parsed.accessToken.length > 0 &&
        typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0
      ) {
        return parsed as EmailLinkUpgradeCompletionPayload;
      }
      lastError = new Error('Invalid email-link completion payload.');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('Email-link completion key is unavailable.');
}

export async function verifyPhoneCodeWithActiveSecrets(
  env: Env,
  code: string,
  secretHash: string,
): Promise<boolean> {
  const secrets = Array.from(new Set(
    [env.JWT_USER_SECRET, env.JWT_USER_SECRET_OLD]
      .filter((value): value is string => typeof value === 'string' && value.length > 0),
  ));
  for (const secret of secrets) {
    if (await verifyOtpSecret(code, secretHash, secret)) return true;
  }
  return false;
}

export async function verifyEmailOtpWithActiveSecrets(
  env: Env,
  code: string,
  secretHash: string,
): Promise<boolean> {
  return verifyPhoneCodeWithActiveSecrets(env, code, secretHash);
}

export async function decryptTotpFactorSecret(
  env: Env,
  db: AuthDb,
  factor: Record<string, unknown>,
): Promise<string> {
  const encrypted = factor.secret as string;
  const currentSecret = getUserSecret(env);
  try {
    return await decryptSecret(encrypted, currentSecret);
  } catch (primaryErr) {
    const oldSecret = env.JWT_USER_SECRET_OLD;
    if (!oldSecret || oldSecret === currentSecret) throw primaryErr;
    const plaintext = await decryptSecret(encrypted, oldSecret);
    if (typeof factor.id === 'string' && typeof db.updateMfaFactorSecret === 'function') {
      const reEncrypted = await encryptSecret(plaintext, currentSecret);
      await db.updateMfaFactorSecret(factor.id, reEncrypted).catch(() => {});
    }
    return plaintext;
  }
}

export async function recoverPhoneLinkUpgrade(
  env: Env,
  db: AuthDb,
  userId: string,
  phone: string,
  submittedCode: string,
): Promise<RecoveredPhoneLinkUpgrade | null> {
  const completion = await db.getPhoneLinkUpgradeCompletion(phone);
  if (!completion || completion.userId !== userId || completion.subject !== phone) return null;

  const codeMatches = !!completion.secretHash
    && await verifyPhoneCodeWithActiveSecrets(env, submittedCode, completion.secretHash);
  if (!codeMatches) {
    throw new FlareBaseError(401, 'Invalid OTP code.', undefined, 'invalid-otp');
  }
  if (!completion.payload) {
    throw new FlareBaseError(409, 'Phone linking completion is unavailable.', undefined, 'auth-state-changed');
  }

  let payload: PhoneLinkUpgradeCompletionPayload;
  try {
    payload = await decryptPhoneLinkCompletion(env, completion.payload);
  } catch {
    throw new FlareBaseError(409, 'Phone linking completion is no longer recoverable.', undefined, 'auth-state-changed');
  }
  if (payload.userId !== userId || payload.phone !== phone) {
    throw new FlareBaseError(409, 'Phone linking completion ownership changed.', undefined, 'auth-state-changed');
  }

  const session = await db.getActiveReplacementSession(payload.sessionId, userId, new Date().toISOString());
  if (!session || session.refreshToken !== payload.refreshToken) {
    throw new FlareBaseError(409, 'Phone linking replacement session is no longer active.', undefined, 'auth-state-changed');
  }

  const user = await db.getUserById(userId);
  if (
    !user || user.phone !== phone ||
    Number(user.isAnonymous) !== 0 || Number(user.phoneVerified) !== 1 ||
    authView.isUserDisabled(user)
  ) {
    throw new FlareBaseError(409, 'Phone linking account state changed.', undefined, 'auth-state-changed');
  }

  return {
    user,
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    sessionId: payload.sessionId,
  };
}

export async function recoverEmailLinkUpgrade(
  env: Env,
  db: AuthDb,
  userId: string,
  initiatingSessionId: string,
  email: string,
  submittedPassword: string,
): Promise<RecoveredEmailLinkUpgrade | null> {
  const completion = await db.getEmailLinkUpgradeCompletion(userId, email);
  if (!completion || completion.userId !== userId || completion.subject !== email) return null;

  const passwordMatchesProof = !!completion.secretHash
    && await verifyEmailLinkPasswordProof(
      env,
      userId,
      initiatingSessionId,
      email,
      submittedPassword,
      completion.secretHash,
    );
  if (!passwordMatchesProof) {
    throw new FlareBaseError(401, 'Invalid email or password.', undefined, 'invalid-credentials');
  }
  if (!completion.payload) {
    throw new FlareBaseError(409, 'Email linking completion is unavailable.', undefined, 'auth-state-changed');
  }

  let payload: EmailLinkUpgradeCompletionPayload;
  try {
    payload = await decryptEmailLinkCompletion(env, completion.payload);
  } catch {
    throw new FlareBaseError(409, 'Email linking completion is no longer recoverable.', undefined, 'auth-state-changed');
  }
  if (
    payload.userId !== userId ||
    payload.initiatingSessionId !== initiatingSessionId ||
    payload.email !== email
  ) {
    throw new FlareBaseError(409, 'Email linking completion ownership changed.', undefined, 'auth-state-changed');
  }

  const session = await db.getActiveReplacementSession(payload.sessionId, userId, new Date().toISOString());
  if (!session || session.refreshToken !== payload.refreshToken) {
    throw new FlareBaseError(409, 'Email linking replacement session is no longer active.', undefined, 'auth-state-changed');
  }

  const user = await db.getUserById(userId);
  const storedPasswordHash = typeof user?.passwordHash === 'string' ? user.passwordHash : '';
  if (
    !user || user.email !== email || Number(user.isAnonymous) !== 0 ||
    authView.isUserDisabled(user) || !storedPasswordHash ||
    !await verifyPassword(submittedPassword, storedPasswordHash)
  ) {
    throw new FlareBaseError(409, 'Email linking account state changed.', undefined, 'auth-state-changed');
  }

  return {
    user,
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    sessionId: payload.sessionId,
  };
}

export function parseTTLtoMs(ttl: string): number {
  const match = ttl.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 15 * 60 * 1000; // default 15m
  const value = parseInt(match[1], 10);
  switch (match[2]) {
    case 's': return value * 1000;
    case 'm': return value * 60 * 1000;
    case 'h': return value * 60 * 60 * 1000;
    case 'd': return value * 24 * 60 * 60 * 1000;
    default: return 15 * 60 * 1000;
  }
}

export async function hashRecoveryCode(code: string): Promise<string> {
  const encoded = new TextEncoder().encode(code);
  const hash = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(hash);
  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function verifyRecoveryCode(code: string, storedHash: string): Promise<boolean> {
  const hash = await hashRecoveryCode(code);
  if (hash.length !== storedHash.length) return false;
  let result = 0;
  for (let i = 0; i < hash.length; i++) {
    result |= hash.charCodeAt(i) ^ storedHash.charCodeAt(i);
  }
  return result === 0;
}

/**
 * Rotate refresh token — D1-based.
 */
export const REFRESH_TOKEN_GRACE_PERIOD_MS = 30_000;

export function isWithinRefreshTokenGrace(session: Record<string, unknown>): boolean {
  const rotatedTime = new Date(String(session.rotatedAt ?? '')).getTime();
  return Number.isFinite(rotatedTime)
    && Date.now() - rotatedTime <= REFRESH_TOKEN_GRACE_PERIOD_MS;
}

export async function rotateRefreshTokenFlow(
  env: Env,
  ctx: WorkerBackground,
  session: Record<string, unknown>,
  userId: string,
  workerUrl?: string,
): Promise<{ user: Record<string, unknown>; accessToken: string; refreshToken: string; sessionId: string }> {
  const db = envAuthDb(env);
  const user = await db.getUserById(userId);
  if (!user) throw new FlareBaseError(401, 'User not found.', undefined, 'invalid-credentials');

  if (authView.isUserDisabled(user)) {
    throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
  }

  const newRefreshToken = await signRefreshToken(
    { sub: userId, type: 'refresh', jti: session.id as string },
    getUserSecret(env),
    getRefreshTokenTTL(env),
  );
  const refreshTTLSeconds = parseDuration(getRefreshTokenTTL(env));
  const expiresAt = new Date(Date.now() + refreshTTLSeconds * 1000).toISOString();

  const rotated = await db.rotateRefreshToken(
    session.id as string,
    newRefreshToken,
    session.refreshToken as string,
    expiresAt,
  );

  if (!rotated) {
    // Another request won the same-token rotation. Preserve the documented
    // grace behavior by returning that winner's token, never our uncommitted
    // token. A deleted/expired/re-rotated session fails closed.
    const winner = await db.getSessionByRefreshToken(
      session.refreshToken as string,
      userId,
    );
    if (winner?.matchType !== 'previous' || !isWithinRefreshTokenGrace(winner.session)) {
      throw new FlareBaseError(401, 'Refresh token is no longer current.', undefined, 'invalid-refresh-token');
    }
    const sessionId = winner.session.id as string;
    return {
      user: authView.sanitizeUser(user),
      accessToken: await generateAccessToken(env, user, undefined, sessionId),
      refreshToken: winner.session.refreshToken as string,
      sessionId,
    };
  }

  // onTokenRefresh hook — blocking, returns custom claims
  let hookClaims: Record<string, unknown> | undefined;
  try {
    const result = await executeAuthHook(env, ctx, 'onTokenRefresh', authView.sanitizeUser(user), { blocking: true, workerUrl });
    if (result && typeof result === 'object') {
      hookClaims = result;
    }
  } catch {
    console.error('[FlareBase] onTokenRefresh hook failed, proceeding without hook claims');
  }

  const sessionId = session.id as string;
  const accessToken = await generateAccessToken(env, user, hookClaims, sessionId);

  return {
    user: authView.sanitizeUser(user),
    accessToken,
    refreshToken: newRefreshToken,
    sessionId,
  };
}

/**
 * Sync user data to _users_public and KV cache.
 */
export function syncUserPublic(
  env: Env,
  ctx: WorkerBackground,
  userId: string,
  userData: Record<string, unknown>,
  isSync: boolean = false,
): Promise<void> | void {
  const authDb = envAuthDb(env);
  if (isSync) {
    return syncPublicUserProjection(authDb, userId, userData, {
      executionCtx: ctx,
      kv: getInternalKv(env),
      awaitCacheWrites: true,
    });
  }
  queuePublicUserProjectionSync(authDb, userId, userData, {
    executionCtx: ctx,
    kv: getInternalKv(env),
  });
}

/**
 * Execute auth hooks for a given event — D1-based (no re-entrancy concern).
 */
export async function executeAuthHook(
  env: Env,
  ctx: WorkerBackground,
  event: AuthTrigger['event'],
  userData: Record<string, unknown>,
  options: {
    blocking?: boolean;
    ip?: string;
    userAgent?: string;
    workerUrl?: string;
    authMethod?: string;
    authProvider?: string;
  } = {},
): Promise<Record<string, unknown> | void> {
  const functions = getFunctionsByTrigger('auth', { type: 'auth', event } as AuthTrigger);
  if (functions.length === 0) return;

  const HOOK_TIMEOUT_MS = 5000;
  const config = parseConfig(env);
  const serviceKey = resolveRootServiceKey(config, env);
  const request = new Request('http://internal/auth-hook');
  const admin = buildFunctionContext({
    request,
    auth: null,
    config,
    env,
    executionCtx: ctx,
    workerUrl: options.workerUrl,
    serviceKey,
  }).admin;
  const mergedBlockingResult: Record<string, unknown> = {};

  for (const { name, definition } of functions) {
    try {
      const authAdmin = {
        ...admin.auth,
        async createUser(_data: {
          email: string;
          password: string;
          displayName?: string;
          role?: string;
        }) {
          throw new Error(
            'admin.auth.createUser() is not available inside auth hooks. ' +
            'Use the Admin API or SDK for user creation.',
          );
        },
        async deleteUser(_userId: string) {
          throw new Error(
            'admin.auth.deleteUser() is not available inside auth hooks. ' +
            'Use the Admin API or SDK for user deletion.',
          );
        },
      };

      const hookCtx: Record<string, unknown> = {
        request: request.clone(),
        auth: null,
        admin: { ...admin, auth: authAdmin },
        data: {
          after: userData,
          ...(options.authMethod ? { authMethod: options.authMethod } : {}),
          ...(options.authProvider ? { authProvider: options.authProvider } : {}),
        },
        ...(options.ip ? { ip: options.ip } : {}),
        ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      };

      if (options.blocking) {
        const result = await Promise.race([
          definition.handler(hookCtx),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Auth hook '${name}' timed out (5s)`)), HOOK_TIMEOUT_MS),
          ),
        ]);
        if (result && typeof result === 'object') {
          Object.assign(mergedBlockingResult, result as Record<string, unknown>);
        }
      } else {
        ctx.waitUntil(
          definition.handler(hookCtx).catch((err: unknown) => {
            console.error(`[FlareBase] Auth hook '${name}' (${event}) failed:`, err);
          }),
        );
      }
    } catch (err) {
      if (options.blocking) {
        console.error(`[FlareBase] Blocking auth hook '${name}' (${event}) failed:`, err);
        throw new FlareBaseError(403, `Auth hook '${name}' rejected the operation.`, undefined, 'hook-rejected');
      }
      console.error(`[FlareBase] Auth hook '${name}' (${event}) error:`, err);
    }
  }

  if (options.blocking && Object.keys(mergedBlockingResult).length > 0) {
    return mergedBlockingResult;
  }
}

/**
 * Send email with optional auth.handlers.email.onSend interception.
 * The optional `locale` parameter is passed through to the onSend hook.
 */
export async function sendMailWithHook(
  env: Env,
  ctx: WorkerBackground,
  provider: EmailSender,
  type: MailType,
  to: string,
  subject: string,
  html: string,
  locale?: string,
): Promise<{ success: boolean; messageId?: string }> {
  const config = parseConfig(env);
  const onSend = getAuthHandlers(config)?.email?.onSend;

  let finalSubject = subject;
  let finalHtml = html;

  if (onSend) {
    const MAIL_HOOK_TIMEOUT = 5000;
    const mailCtx: MailHookCtx = {
      waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
    };

    try {
      const result = await Promise.race([
        Promise.resolve(onSend(type, to, finalSubject, finalHtml, mailCtx, locale)),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Mail hook timed out')), MAIL_HOOK_TIMEOUT),
        ),
      ]);

      if (result) {
        if (result.subject) finalSubject = result.subject;
        if (result.html) finalHtml = result.html;
      }
    } catch (err) {
      console.error('[FlareBase] auth.handlers.email.onSend rejected or timed out:', err);
      throw new FlareBaseError(403, 'Mail hook rejected the email.', undefined, 'hook-rejected');
    }
  }

  const result = await provider.send({ to, subject: finalSubject, html: finalHtml });
  if (!result.success) {
    throw new FlareBaseError(502, 'Email delivery failed.', undefined, 'email-delivery-failed');
  }
  return result;
}

export async function dispatchAdminPasswordResetEmail(
  env: Env,
  ctx: WorkerBackground,
  user: Record<string, unknown>,
  token: string,
  acceptLanguage?: string,
): Promise<boolean> {
  const email = typeof user.email === 'string' ? user.email : null;
  const emailConfig = getEmailConfig(env);
  const provider = getEmailSender(emailConfig, env);
  if (!provider || !email) {
    return false;
  }

  const fallbackResetUrl = emailConfig?.resetUrl
    ? emailConfig.resetUrl.replace('{token}', token)
    : `#reset-password?token=${token}`;
  const resetUrl = buildEmailActionUrl({
    redirectUrl: null,
    fallbackUrl: fallbackResetUrl,
    token,
    type: 'password-reset',
  });

  const locale = resolveEmailLocale(
    env,
    (user.locale as string | null) ?? null,
    parseAcceptLanguage(acceptLanguage),
  );
  const html = renderPasswordReset({
    appName: getAppName(env),
    resetUrl,
    token,
    expiresInMinutes: 60,
  }, resolveLocalizedString(getEmailTemplates(env)?.passwordReset, locale), locale);

  const defaultSubject = getDefaultSubject(locale, 'passwordReset')
    .replace(/\{\{appName\}\}/g, getAppName(env));
  await sendMailWithHook(
    env,
    ctx,
    provider,
    'passwordReset',
    email,
    resolveSubject(env, 'passwordReset', defaultSubject, locale),
    html,
    locale,
  );
  return true;
}

export async function sendSmsWithHook(
  env: Env,
  ctx: WorkerBackground,
  provider: SmsProvider,
  type: SmsType,
  to: string,
  body: string,
): Promise<void> {
  const onSend = getAuthHandlers(parseConfig(env))?.sms?.onSend;
  let finalBody = body;

  if (onSend) {
    const SMS_HOOK_TIMEOUT = 5000;
    const smsCtx: SmsHookCtx = {
      waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
    };

    try {
      const result = await Promise.race([
        Promise.resolve(onSend(type, to, finalBody, smsCtx)),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SMS hook timed out')), SMS_HOOK_TIMEOUT),
        ),
      ]);

      if (result?.body) {
        finalBody = result.body;
      }
    } catch (err) {
      console.error('[FlareBase] auth.handlers.sms.onSend rejected or timed out:', err);
      throw new FlareBaseError(403, 'SMS hook rejected the SMS.', undefined, 'hook-rejected');
    }
  }

  const result = await provider.send({ to, body: finalBody });
  if (!result.success) {
    throw new FlareBaseError(502, 'SMS delivery failed.', undefined, 'sms-delivery-failed');
  }
}

export function getClientIP(env: Env, request: Request): string {
  return getTrustedClientIp(env, request) ?? '0.0.0.0';
}

export function getAnonymousAuthEnabled(env: Env): boolean {
  try {
    const config = parseConfig(env);
    return !!config?.auth?.anonymousAuth;
  } catch {
    return false;
  }
}
