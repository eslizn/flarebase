import type { Env } from '../types.js';
import { getTrustedClientIp } from './client-ip.js';
import { isIpInCidr } from './cidr.js';
import { isTrustedFlareBaseLocalDevBuild, isTrustedFlareBaseTestBuild } from './release-runtime-integrity.js';
import { parseConfig } from './runtime-config.js';

/** Only explicitly opted-in challenge responses may use the trusted local fallback. */
export function mayReturnAuthDebugSecret(env: Env, request: Request, allowLocal = false): boolean {
  if (isTrustedFlareBaseTestBuild() && (env.FLAREBASE_TEST === '1' || env.FLAREBASE_TEST === 'true')) {
    return true;
  }
  if (!allowLocal || !isTrustedFlareBaseLocalDevBuild() || env.FLAREBASE_RUNTIME_MODE !== 'local-development'
    || parseConfig(env).release === true) return false;

  const { hostname } = new URL(request.url);
  const ip = getTrustedClientIp(env, request);
  return !!ip && (ip === '::1' || ip === '[::1]' || isIpInCidr(ip, '127.0.0.0/8'))
    && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}
