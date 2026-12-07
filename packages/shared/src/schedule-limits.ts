/** Limits for managed schedule configuration and diagnostic messages. */
export const MAX_MANAGED_CRON_UTF8_BYTES = 256;
export const MAX_MANAGED_SCHEDULE_TARGET_ID_UTF8_BYTES = 256;
export const MAX_MANAGED_SCHEDULE_ENTRIES = 4_096;
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error('maxBytes must be a non-negative safe integer.');
  }
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= maxBytes) return value;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let end = maxBytes; end >= 0; end -= 1) {
    try {
      return decoder.decode(encoded.slice(0, end));
    } catch {
      // Move to the prior complete UTF-8 code point.
    }
  }
  return '';
}

export function assertManagedCronWireBound(value: string, context = 'cron'): void {
  const bytes = utf8ByteLength(value);
  if (bytes === 0 || bytes > MAX_MANAGED_CRON_UTF8_BYTES) {
    throw new Error(
      `${context} must encode to 1-${MAX_MANAGED_CRON_UTF8_BYTES} UTF-8 bytes.`,
    );
  }
}

export function assertManagedScheduleTargetIdWireBound(
  value: string,
  context = 'schedule target id',
): void {
  const bytes = utf8ByteLength(value);
  if (bytes === 0 || bytes > MAX_MANAGED_SCHEDULE_TARGET_ID_UTF8_BYTES) {
    throw new Error(
      `${context} must encode to 1-${MAX_MANAGED_SCHEDULE_TARGET_ID_UTF8_BYTES} UTF-8 bytes.`,
    );
  }
}
