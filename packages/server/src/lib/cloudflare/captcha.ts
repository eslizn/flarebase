import type { TurnstileVerifier } from './edge-types.js';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_RESPONSE_BYTES = 64 * 1024;

async function readResponse(response: Response): Promise<Record<string, unknown> | null> {
  const length = Number(response.headers.get('content-length') ?? '0');
  if (!response.body) return null;
  if (length > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    return null;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const result: unknown = JSON.parse(text);
    return result !== null && typeof result === 'object' && !Array.isArray(result)
      ? result as Record<string, unknown> : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function cloudflareCaptcha(options: { secret: string; timeoutMs: number }): TurnstileVerifier {
  return {
    async verify({ token, clientIp }) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
      try {
        const response = await fetch(SITEVERIFY_URL, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            secret: options.secret,
            response: token,
            ...(clientIp ? { remoteip: clientIp } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          return { status: 'unavailable', transient: response.status === 429 || response.status >= 500 };
        }
        const result = await readResponse(response);
        if (!result) return { status: 'unavailable', transient: false };
        const reasons = Array.isArray(result['error-codes'])
          ? result['error-codes'].filter((code): code is string => typeof code === 'string')
          : [];
        // Only transport failures can be transient. Response data cannot opt an
        // invalid token into the caller's fail-open policy.
        if (reasons.includes('internal-error')) return { status: 'unavailable', transient: false };
        if (result.success !== true) return { status: 'rejected', reasons };
        return {
          status: 'verified',
          ...(typeof result.action === 'string' ? { action: result.action } : {}),
          ...(typeof result.hostname === 'string' ? { hostname: result.hostname } : {}),
        };
      } catch {
        return { status: 'unavailable', transient: true };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
