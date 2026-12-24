import type { Context } from 'hono';
import { type HonoEnv } from '../../lib/hono.js';
import { type StorageMetadata } from '../../lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { timingSafeEqual } from '../../lib/service-key.js';
import { FlareBaseError } from '@flarebase/shared';
import { normalizeStorageContentType } from '../../lib/storage-content-security.js';
import {
  assertSignedMultipartUploadGrant,
  assertSignedUploadGrantActive,
  createSignedUploadGrantId,
} from '../../lib/signed-upload-grants.js';

export type SignedTokenClaims = {
  expiresAt: number;
  maxBytes: number | null;
  grantId: string | null;
  purpose: 'download' | 'upload' | null;
  file?: SignedTokenFileMetadata | null;
};

export type SignedTokenFileMetadata = {
  size: number;
  contentType?: string;
  etag?: string;
  uploadedAt?: string;
  uploadedBy?: string | null;
  customMetadata?: Record<string, string>;
};

export type SignedTokenOptions = {
  maxBytes?: number | null;
  grantId?: string | null;
  file?: SignedTokenFileMetadata | null;
};

export function parseByteSize(value?: string): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = trimmed.match(/^(\d+)(B|KB|MB|GB)$/i);
  if (!match) {
    throw new FlareBaseError(400, 'Invalid maxFileSize. Use a byte size like 128B, 1KB, 5MB, or 1GB.', undefined, 'validation-failed');
  }

  const amount = parseInt(match[1], 10);
  const unit = match[2].toUpperCase();
  const multiplier = unit === 'B'
    ? 1
    : unit === 'KB'
      ? 1024
      : unit === 'MB'
        ? 1024 * 1024
        : 1024 * 1024 * 1024;

  const bytes = amount * multiplier;
  if (!Number.isSafeInteger(bytes)) {
    throw new FlareBaseError(400, 'Invalid maxFileSize. The byte size is too large.', undefined, 'validation-failed');
  }
  return bytes;
}

/**
 * Parse duration string (e.g. '1h', '30m') to **milliseconds** (max 7 days; defaults to 1h on invalid input).
 * Note: `lib/jwt.ts` `parseDurationSeconds` returns **seconds** instead and throws on invalid input.
 */
export function parseDurationMs(str: string): number {
  const match = str.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 3600 * 1000; // default 1h
  const value = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 3600 * 1000, d: 86400 * 1000 };
  const ms = value * (multipliers[unit] || 3600 * 1000);
  const MAX_MS = 7 * 86400 * 1000; // 7 days max for signed URLs
  return Math.min(ms, MAX_MS);
}

/** Alias of {@link parseDurationMs} (returns **milliseconds**). */
export const parseDuration = parseDurationMs;

export function emptySignedTokenClaims(expiresAt = 0, maxBytes: number | null = null): SignedTokenClaims {
  return { expiresAt, maxBytes, grantId: null, purpose: null, file: null };
}

export function normalizeSignedTokenOptions(
  options?: number | null | SignedTokenOptions,
): Required<Pick<SignedTokenOptions, 'maxBytes' | 'grantId'>> & Pick<SignedTokenOptions, 'file'> {
  const rawMaxBytes = typeof options === 'object' && options !== null
    ? options.maxBytes
    : options;
  const maxBytes = typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes)
    ? Math.max(0, Math.trunc(rawMaxBytes))
    : null;
  const file = typeof options === 'object' && options !== null
    ? normalizeSignedFileMetadata(options.file)
    : null;
  const rawGrantId = typeof options === 'object' && options !== null
    ? options.grantId
    : null;
  const grantId = typeof rawGrantId === 'string' && /^[a-f0-9]{32}$/.test(rawGrantId)
    ? rawGrantId
    : null;
  return { maxBytes, grantId, file };
}

export function normalizeSignedFileMetadata(file?: SignedTokenFileMetadata | null): SignedTokenFileMetadata | null {
  if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0) {
    return null;
  }

  const customMetadata: Record<string, string> = {};
  if (file.customMetadata && typeof file.customMetadata === 'object') {
    for (const [key, value] of Object.entries(file.customMetadata)) {
      if (typeof value === 'string') customMetadata[key] = value;
    }
  }

  const normalized: SignedTokenFileMetadata = {
    size: Math.trunc(file.size),
  };
  if (typeof file.contentType === 'string' && file.contentType) normalized.contentType = file.contentType;
  if (typeof file.etag === 'string' && file.etag) normalized.etag = file.etag;
  if (typeof file.uploadedAt === 'string' && file.uploadedAt) normalized.uploadedAt = file.uploadedAt;
  if (typeof file.uploadedBy === 'string' || file.uploadedBy === null) normalized.uploadedBy = file.uploadedBy;
  if (Object.keys(customMetadata).length > 0) normalized.customMetadata = customMetadata;
  return normalized;
}

export function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeBase64Url(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function signedFileMetadataFromObject(obj: StorageMetadata): SignedTokenFileMetadata {
  return {
    size: obj.size,
    contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
    etag: obj.etag,
    uploadedAt: obj.uploadedAt?.toISOString(),
  };
}

/** Create HMAC-based signed URL token. */
export async function createSignedToken(
  key: string,
  bucket: string,
  expiresAt: number,
  secret: string,
  options?: number | null | SignedTokenOptions,
): Promise<string> {
  const encoder = new TextEncoder();
  const { maxBytes: normalizedMaxBytes, grantId, file } = normalizeSignedTokenOptions(options);
  if (grantId) {
    const payload = encodeBase64Url(JSON.stringify({
      v: 3,
      bucket,
      key,
      exp: Math.trunc(expiresAt),
      max: normalizedMaxBytes,
      grant: grantId,
      purpose: 'upload',
    }));
    const data = `v3.${payload}`;
    const cryptoKey = await crypto.subtle.importKey(
      'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
    const sigHex = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `${data}.${sigHex}`;
  }
  if (file) {
    const payload = encodeBase64Url(JSON.stringify({
      v: 2,
      bucket,
      key,
      exp: Math.trunc(expiresAt),
      max: normalizedMaxBytes,
      file,
    }));
    const data = `v2.${payload}`;
    const cryptoKey = await crypto.subtle.importKey(
      'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
    const sigHex = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `${data}.${sigHex}`;
  }

  const data = `${bucket}:${key}:${expiresAt}:${normalizedMaxBytes ?? ''}`;
  const cryptoKey = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
  const sigHex = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
  return normalizedMaxBytes === null
    ? `${expiresAt}.${sigHex}`
    : `${expiresAt}.${normalizedMaxBytes}.${sigHex}`;
}

export function createSignedUploadToken(
  key: string,
  bucket: string,
  expiresAt: number,
  secret: string,
  maxBytes: number | null = null,
): Promise<string> {
  return createSignedToken(key, bucket, expiresAt, secret, {
    maxBytes,
    grantId: createSignedUploadGrantId(),
  });
}

/** Verify HMAC-based signed URL token. */
export async function verifySignedToken(
  token: string,
  key: string,
  bucket: string,
  secret: string,
): Promise<{ valid: boolean; claims: SignedTokenClaims }> {
  const parts = token.split('.');
  if (parts.length === 3 && (parts[0] === 'v2' || parts[0] === 'v3')) {
    const version = parts[0] === 'v3' ? 3 : 2;
    const payload = parts[1]!;
    const signature = parts[2]!;
    let claims: SignedTokenClaims;
    try {
      const parsed = JSON.parse(decodeBase64Url(payload)) as {
        v?: unknown;
        bucket?: unknown;
        key?: unknown;
        exp?: unknown;
        max?: unknown;
        grant?: unknown;
        purpose?: unknown;
        file?: unknown;
      };
      const expiresAt = typeof parsed.exp === 'number' ? Math.trunc(parsed.exp) : NaN;
      const maxBytes = typeof parsed.max === 'number' && Number.isFinite(parsed.max)
        ? Math.max(0, Math.trunc(parsed.max))
        : null;
      const grantId = typeof parsed.grant === 'string' && /^[a-f0-9]{32}$/.test(parsed.grant)
        ? parsed.grant
        : null;
      const purpose = version === 3
        ? (parsed.purpose === 'upload' ? 'upload' : null)
        : 'download';
      const file = normalizeSignedFileMetadata(parsed.file as SignedTokenFileMetadata | null | undefined);
      claims = { expiresAt, maxBytes, grantId, purpose, file };
      if (
        parsed.v !== version
        || parsed.bucket !== bucket
        || parsed.key !== key
        || !Number.isFinite(expiresAt)
        || Date.now() >= expiresAt
        || (version === 3 && (!grantId || purpose !== 'upload'))
      ) {
        return { valid: false, claims };
      }
    } catch {
      return { valid: false, claims: emptySignedTokenClaims() };
    }

    const encoder = new TextEncoder();
    const data = `v${version}.${payload}`;
    const cryptoKey = await crypto.subtle.importKey(
      'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const expected = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
    const expectedHex = Array.from(new Uint8Array(expected)).map(b => b.toString(16).padStart(2, '0')).join('');
    return {
      valid: timingSafeEqual(signature, expectedHex),
      claims,
    };
  }

  if (parts.length !== 2 && parts.length !== 3) {
    return { valid: false, claims: emptySignedTokenClaims() };
  }
  const expiresAt = parseInt(parts[0]!, 10);
  const maxBytes = parts.length === 3 ? parseInt(parts[1]!, 10) : null;
  const signature = parts[parts.length - 1]!;

  if (isNaN(expiresAt) || Date.now() >= expiresAt) {
    return { valid: false, claims: emptySignedTokenClaims(expiresAt, Number.isFinite(maxBytes ?? NaN) ? maxBytes : null) };
  }
  if (parts.length === 3 && !Number.isFinite(maxBytes)) {
    return { valid: false, claims: emptySignedTokenClaims(expiresAt) };
  }

  const encoder = new TextEncoder();
  const data = `${bucket}:${key}:${expiresAt}:${parts.length === 3 ? maxBytes : ''}`;
  const cryptoKey = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const expected = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
  const expectedHex = Array.from(new Uint8Array(expected)).map(b => b.toString(16).padStart(2, '0')).join('');
  return {
    valid: timingSafeEqual(signature, expectedHex),
    claims: {
      expiresAt,
      maxBytes: parts.length === 3 ? maxBytes : null,
      grantId: null,
      purpose: null,
      file: null,
    },
  };
}

export async function verifySignedUploadQuery(
  c: Context<HonoEnv>,
  bucketName: string,
  key: string,
  multipartUploadId?: string,
): Promise<SignedTokenClaims | null> {
  const token = c.req.query('token');
  const tokenKey = c.req.query('key');
  if (!token) return null;
  if (tokenKey && tokenKey !== key) {
    throw new FlareBaseError(400, 'Signed upload key mismatch.', undefined, 'validation-failed');
  }
  const secret = c.env.JWT_USER_SECRET;
  if (!secret) {
    throw new FlareBaseError(403, 'Signed upload tokens require JWT_USER_SECRET to be configured.', undefined, 'access-denied');
  }
  const verified = await verifySignedToken(token, key, bucketName, secret);
  if (!verified.valid || verified.claims.purpose !== 'upload') {
    throw new FlareBaseError(403, 'Signed upload token is invalid or expired.', undefined, 'access-denied');
  }
  if (multipartUploadId === undefined) {
    await assertSignedUploadGrantActive(getObjectStorage(c.env), verified.claims);
  } else {
    await assertSignedMultipartUploadGrant(getObjectStorage(c.env), verified.claims, multipartUploadId);
  }
  return verified.claims;
}

export async function verifySignedDownloadQuery(
  c: Context<HonoEnv>,
  bucketName: string,
  key: string,
): Promise<SignedTokenClaims | null> {
  const token = c.req.query('token');
  if (!token) return null;

  // Asymmetric fail-closed: without a signing secret, or with an invalid or
  // upload-scoped token, normal storage read rules remain authoritative.
  const secret = c.env.JWT_USER_SECRET;
  if (!secret) return null;
  const verified = await verifySignedToken(token, key, bucketName, secret);
  if (!verified.valid || verified.claims.purpose === 'upload') return null;
  if (!verified.claims.file?.etag) throw signedDownloadPreconditionError();
  return verified.claims;
}

export function signedDownloadPreconditionError(): FlareBaseError {
  return new FlareBaseError(
    412,
    'Signed download URL no longer matches the current object version. Create a new signed URL.',
    undefined,
    'failed-precondition',
  );
}

export function assertSignedDownloadObjectMatches(
  claims: SignedTokenClaims | null,
  object: StorageMetadata,
): void {
  if (!claims) return;
  const signed = claims.file;
  if (!signed?.etag) throw signedDownloadPreconditionError();

  const signedContentType = normalizeStorageContentType(signed.contentType);
  const actualContentType = normalizeStorageContentType(object.httpMetadata?.contentType);
  if (
    object.etag !== signed.etag
    || object.size !== signed.size
    || actualContentType !== signedContentType
  ) {
    throw signedDownloadPreconditionError();
  }
}
