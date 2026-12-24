/** Extract a readable message from an unknown caught value. */
export function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (
    typeof err === 'object'
    && err !== null
    && 'message' in err
    && typeof (err as { message?: unknown }).message === 'string'
    && (err as { message: string }).message
  ) {
    return (err as { message: string }).message;
  }
  return fallback;
}
