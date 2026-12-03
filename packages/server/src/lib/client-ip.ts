import type { RuntimeHeaders } from '@flarebase/ports';
import { getRuntimePort } from './request-ports.js';

/** Resolve the client IP from the runtime-authorized ingress, never a routing hint. */
export function getTrustedClientIp(env: unknown, reader?: RuntimeHeaders): string | undefined {
  return getRuntimePort(env).clientIp(reader);
}
