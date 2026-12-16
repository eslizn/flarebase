import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { FlareBaseError } from '@flarebase/shared';
import type { ErrorResponse, FieldError } from '@flarebase/shared';
import type { HonoEnv } from './hono.js';

/**
 * Create a validation error (400).
 */
export function validationError(
  message: string,
  fields?: Record<string, FieldError>,
  slug?: string,
): FlareBaseError {
  return new FlareBaseError(400, message, fields, slug || 'validation-failed');
}

/**
 * Create an unauthorized error (401).
 */
export function unauthorizedError(message = 'Unauthorized.', slug?: string): FlareBaseError {
  return new FlareBaseError(401, message, undefined, slug || 'unauthenticated');
}

/**
 * Create a forbidden error (403).
 */
export function forbiddenError(message = 'Access denied.', slug?: string): FlareBaseError {
  return new FlareBaseError(403, message, undefined, slug || 'forbidden');
}

/**
 * Create a not found error (404).
 */
export function notFoundError(message = 'Not found.', slug?: string): FlareBaseError {
  return new FlareBaseError(404, message, undefined, slug || 'not-found');
}

/**
 * Create a method not allowed error (405).
 */
export function methodNotAllowedError(message = 'Method not allowed.'): FlareBaseError {
  return new FlareBaseError(405, message, undefined, 'method-not-allowed');
}

/**
 * Create a rate limit error (429).
 */
export function rateLimitError(retryAfter: number): FlareBaseError {
  return new FlareBaseError(429, `Too many requests. Retry after ${retryAfter} seconds.`, undefined, 'rate-limited');
}

/**
 * Normalize user-defined hook errors into client-facing FlareBase errors.
 * Hooks often throw plain `Error` instances; those should reject the request
 * with a 4xx instead of surfacing as a 500.
 *
 * Prefixes the error message with the hook source so developers know
 * where to look when debugging.
 */
export function hookRejectedError(
  error: unknown,
  fallbackMessage = 'Hook rejected the request.',
  hookName?: string,
): FlareBaseError {
  if (error instanceof FlareBaseError) return error;

  const message = error instanceof Error ? error.message.trim() : '';
  const rawMessage = message || fallbackMessage;
  // Prefix with hook source so developers know where to look
  const safeMessage = hookName
    ? `Hook '${hookName}' rejected: ${rawMessage}`
    : rawMessage;

  if (/auth(entication)? required|unauthorized/i.test(rawMessage)) {
    return unauthorizedError(safeMessage, 'hook-rejected');
  }
  if (/forbidden|denied|blocked|not allowed|only .* can|owner/i.test(rawMessage)) {
    return forbiddenError(safeMessage, 'hook-rejected');
  }
  if (/not found|unknown/i.test(rawMessage)) {
    return notFoundError(safeMessage, 'hook-rejected');
  }
  if (/already exists|already registered|duplicate|conflict/i.test(rawMessage)) {
    return new FlareBaseError(409, safeMessage, undefined, 'hook-rejected');
  }
  if (/too many|rate limit|thrott/i.test(rawMessage)) {
    return new FlareBaseError(429, safeMessage, undefined, 'hook-rejected');
  }

  return new FlareBaseError(400, safeMessage, undefined, 'hook-rejected');
}

/**
 * Normalize low-level database constraint failures into client-facing 4xx errors.
 * Extracts column/table info from the error message when available.
 */
export function normalizeDatabaseError(error: unknown): FlareBaseError | null {
  if (error instanceof FlareBaseError) return error;

  const messages: string[] = [];
  const codes = new Set<string>();
  const visited = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === 'string') {
      const message = current.trim();
      if (message) messages.push(message);
      break;
    }
    if (typeof current !== 'object' || visited.has(current)) break;
    visited.add(current);
    const candidate = current as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof candidate.message === 'string' && candidate.message.trim()) {
      messages.push(candidate.message.trim());
    }
    if (typeof candidate.code === 'string') codes.add(candidate.code.toUpperCase());
    current = candidate.cause;
  }
  const message = messages[0] ?? '';

  const haystack = messages.join('\n');
  if (
    codes.has('ENOSPC')
    || codes.has('EDQUOT')
    || /\bSQLITE_FULL\b|\bdatabase or disk is full\b|\bno space left on device\b|\bdisk quota exceeded\b/i.test(haystack)
  ) {
    return new FlareBaseError(
      507,
      'Persistence storage is full. Free disk space and retry.',
      undefined,
      'insufficient-storage',
    );
  }

  if (!message) return null;

  // Matches both SQLite/D1 ("FOREIGN KEY constraint failed: table.column") and
  // PostgreSQL ('... violates foreign key constraint "table_col_fkey"') phrasings.
  if (/foreign key constraint failed|violates foreign key constraint/i.test(haystack)) {
    const colMatch = haystack.match(/foreign key constraint failed[:\s]*(?:\w+\.)?(\w+)/i);
    const detail = colMatch?.[1]
      ? `Referenced record does not exist (column: '${colMatch[1]}').`
      : 'Referenced record does not exist. Check that all foreign key references point to existing records.';
    return new FlareBaseError(400, detail, undefined, 'foreign-key-failed');
  }

  if (/unique constraint failed|duplicate key value violates unique constraint/i.test(haystack)) {
    // Try to extract column name: "UNIQUE constraint failed: tableName.columnName"
    const colMatch = haystack.match(/(?:unique constraint failed|duplicate key)[:\s]*(?:\w+\.)?(\w+)/i);
    const detail = colMatch?.[1]
      ? `Record already exists (duplicate value in column: '${colMatch[1]}').`
      : 'Record already exists. A unique constraint was violated.';
    return new FlareBaseError(409, detail, undefined, 'record-already-exists');
  }

  // Matches SQLite/D1 ("NOT NULL constraint failed: table.column") and
  // PostgreSQL ('null value in column "col" ... violates not-null constraint').
  if (/not null constraint failed|check constraint failed|null value in column .* violates not-null constraint/i.test(haystack)) {
    const colMatch = haystack.match(/(?:not null|check) constraint failed[:\s]*(?:\w+\.)?(\w+)/i)
      ?? haystack.match(/null value in column "?(\w+)"?/i);
    const detail = colMatch?.[1]
      ? `Database constraint violated (column: '${colMatch[1]}'). Ensure all required fields are provided.`
      : 'Request violates a database constraint. Ensure all required fields are provided.';
    return new FlareBaseError(400, detail, undefined, 'constraint-failed');
  }

  return null;
}

export interface HandleRouteErrorOptions {
  logLabel?: string;
  fallbackMessage?: string;
  beforeResponse?: (c: Context<HonoEnv>) => void;
}

export function handleRouteError(
  err: unknown,
  c: Context<HonoEnv>,
  options: HandleRouteErrorOptions = {},
): Response {
  options.beforeResponse?.(c);

  if (err instanceof SyntaxError) {
    return c.json(
      {
        code: 400,
        message: 'Invalid JSON payload. Please ensure your request body is valid JSON.',
      },
      400,
    );
  }
  if (err instanceof FlareBaseError) {
    return c.json(err.toJSON(), err.code as 400);
  }
  if (err instanceof HTTPException) {
    return c.json({ code: err.status, message: err.message }, err.status as 400);
  }

  const e = err as unknown as Record<string, unknown>;
  if (
    e &&
    typeof e === 'object' &&
    typeof e.code === 'number' &&
    e.code >= 400 &&
    e.code < 600 &&
    typeof e.message === 'string'
  ) {
    const body: { code: number; message: string; slug?: string; data?: unknown } = {
      code: e.code,
      message: e.message,
    };
    if (typeof e.slug === 'string') body.slug = e.slug;
    if (e.data) body.data = e.data;
    return c.json(body, e.code as 400);
  }

  console.error(
    options.logLabel ?? 'Unhandled error:',
    err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err),
  );
  return c.json(
    {
      code: 500,
      message:
        options.fallbackMessage
        ?? `Internal server error while handling '${new URL(c.req.url).pathname}'. Check the worker logs for the original exception.`,
    },
    500,
  );
}

export type { ErrorResponse, FieldError };
