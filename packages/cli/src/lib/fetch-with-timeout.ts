/**
 * Fetch wrapper with AbortController-based timeout.
 *
 * Prevents indefinite hangs on network calls (backup API, export, seed, admin).
 * Default timeout: 30 seconds.
 */

/**
 * Fetch with automatic timeout via AbortController.
 * @param url - Request URL
 * @param init - Standard RequestInit options
 * @param timeoutMs - Timeout in milliseconds (default: 30000)
 */
export function assertHttpUrl(url: string, label = 'URL'): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid ${label}: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported ${label} protocol '${parsed.protocol}': expected http: or https:.`);
  }
  return url;
}

export async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 30000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = init?.signal
    ? AbortSignal.any([controller.signal, init.signal])
    : controller.signal;
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s: ${url}`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
