/**
 * SDK Error classes
 * Extends @flarebase/shared FlareBaseError with SDK-specific error types
 */

import { FlareBaseError } from '@flarebase/shared';

export { FlareBaseError };
export type { ErrorResponse, FieldError } from '@flarebase/shared';

function fallbackErrorMessage(status: number): string {
  switch (status) {
    case 400:
      return 'Bad request. Check the request body and query parameters.';
    case 401:
      return 'Unauthorized. Sign in again and retry.';
    case 403:
      return 'Forbidden. The request was blocked by access rules or missing permissions.';
    case 404:
      return 'Not found. The resource or endpoint does not exist.';
    case 409:
      return 'Conflict. The requested change could not be applied because the resource already exists or changed.';
    case 422:
      return 'Validation failed. Check the submitted values and retry.';
    case 429:
      return 'Rate limited. Slow down and retry in a moment.';
    default:
      if (status >= 500) {
        return 'Server error. Check the FlareBase server logs and retry.';
      }
      return `Request failed with status ${status}.`;
  }
}

function extractMessage(body: unknown): string | null {
  if (typeof body === 'string' && body.trim().length > 0) {
    return body.trim();
  }
  if (!body || typeof body !== 'object') {
    return null;
  }

  const record = body as Record<string, unknown>;
  for (const key of ['message', 'error', 'detail']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }

  return null;
}

function extractCauseMessage(cause: unknown): string | null {
  if (cause instanceof Error && typeof cause.message === 'string' && cause.message.trim().length > 0) {
    return cause.message.trim();
  }
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return cause.trim();
  }
  return null;
}

// Older auth middleware returns `error` instead of `slug`. Other endpoints
// also use `error` for human-readable text, which is not a stable identifier.
function legacyAuthSlug(status: number, error: unknown): string | undefined {
  if (status === 503 && error === 'AUTH_AUTHORITY_UNAVAILABLE') return 'auth-authority-unavailable';
  if (status !== 401) return undefined;
  switch (error) {
    case 'TOKEN_EXPIRED': return 'token-expired';
    case 'TOKEN_INVALID': return 'invalid-token';
    case 'AUTH_NOT_CONFIGURED': return 'auth-not-configured';
    case 'AUTH_FAILED': return 'auth-failed';
    default: return undefined;
  }
}

/**
 * Parse a server error response into a FlareBaseError
 */
export function parseErrorResponse(status: number, body: unknown): FlareBaseError {
  const err = body && typeof body === 'object'
    ? body as Record<string, unknown>
    : null;

  return new FlareBaseError(
    status,
    extractMessage(body) ?? fallbackErrorMessage(status),
    err?.data as Record<string, { code: string; message: string }> | undefined,
    typeof err?.slug === 'string' ? err.slug : legacyAuthSlug(status, err?.error),
  );
}

/**
 * Create a network-level error (fetch failures, timeouts, etc.)
 * Uses slug 'network-error' so callers can distinguish from server errors.
 */
export function networkError(
  message: string,
  options?: { cause?: unknown },
): FlareBaseError {
  const causeMessage = extractCauseMessage(options?.cause);
  return new FlareBaseError(
    0,
    causeMessage && !message.includes(causeMessage)
      ? `${message} Cause: ${causeMessage}`
      : message,
    undefined,
    'network-error',
  );
}

/**
 * Create a caller-configured request deadline error.
 * Uses a distinct slug so applications can avoid blindly retrying a mutation
 * whose response timed out after the server may already have committed it.
 */
export function requestTimeoutError(message: string): FlareBaseError {
  return new FlareBaseError(0, message, undefined, 'request-timeout');
}
