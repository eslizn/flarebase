import type { RuntimeRequest } from '@flarebase/ports';
import { getRuntimePort } from './request-ports.js';

/** Resolve the browser-facing origin for public bearer URLs. */
export function resolvePublicRequestOrigin(env: unknown, reader: RuntimeRequest): string {
  return getRuntimePort(env).publicOrigin(reader);
}
