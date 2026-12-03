import { cloudflareDeploy, type WranglerResourceRunner } from '@flarebase/platform-cloudflare/deploy';
import { fetchWithTimeout } from './fetch-with-timeout.js';
import { wranglerArgs, wranglerCommand } from './wrangler.js';

/** Wire the CLI's installed Wrangler and bounded transport into the provider adapter. */
export function bindCloudflareDeploy(options: {
  accountId: string;
  apiToken?: string;
  resourceConfig?: { cwd: string; configPath: string };
  runResource?: WranglerResourceRunner;
}) {
  return cloudflareDeploy({
    ...options,
    wrangler: args => ({ command: wranglerCommand(), args: wranglerArgs(args) }),
    request: fetchWithTimeout,
  });
}
