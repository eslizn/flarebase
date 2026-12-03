import { execFileSync } from 'node:child_process';
import { parseWranglerSecretNames } from '@flarebase/platform-cloudflare/deploy';
export { parseWranglerSecretNames } from '@flarebase/platform-cloudflare/deploy';
import { wranglerArgs, wranglerCommand } from './wrangler.js';

type WranglerSecretListRunner = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    encoding: 'utf-8';
    stdio: ['ignore', 'pipe', 'ignore'];
    timeout: number;
    env?: NodeJS.ProcessEnv;
  },
) => string;

export const RESERVED_HOSTED_WORKER_SECRET_NAMES = [
  'FLAREBASE_CONFIG',
  'FLAREBASE_TEST',
  'FLAREBASE_TEST_BUILD',
  'FLAREBASE_LOCAL_DEV_BUILD',
  'FLAREBASE_DEV_SIDECAR_PORT',
  'FLAREBASE_INTERNAL_WORKER_URL',
  'FLAREBASE_EMAIL_API_URL',
  'FLAREBASE_SMS_API_URL',
  'FLAREBASE_APP_WEB_VERIFY_EMAIL_URL',
  'FLAREBASE_APP_WEB_RESET_PASSWORD_URL',
  'FLAREBASE_APP_WEB_MAGIC_LINK_URL',
  'FLAREBASE_APP_WEB_CHANGE_EMAIL_URL',
  'FLAREBASE_USE_TEST_CONFIG',
  'VITEST',
  'VITEST_WORKER_ID',
  'VITEST_POOL_ID',
  'NODE_ENV',
  'FLAREBASE_RUNTIME_MODE',
] as const;

export const DEPLOY_CONTROL_WORKER_SECRET_NAMES = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'FLAREBASE_SELF_DESTRUCT_CF_TOKEN',
  'FLAREBASE_STORE_CF_TOKEN',
  'NEON_API_KEY',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'CF_API_TOKEN',
  'CF_ACCOUNT_ID',
] as const;

export function isReservedHostedWorkerSecretName(name: string): boolean {
  return (RESERVED_HOSTED_WORKER_SECRET_NAMES as readonly string[]).includes(name);
}

export function isDeployControlWorkerSecretName(name: string): boolean {
  return (DEPLOY_CONTROL_WORKER_SECRET_NAMES as readonly string[]).includes(name);
}

export function listWranglerSecretNames(
  projectDir: string,
  runner?: WranglerSecretListRunner,
  scope?: { accountId: string; wranglerPath: string },
): Set<string> {
  const run = runner ?? ((command, args, options) => execFileSync(command, args, options));
  const output = run(
    wranglerCommand(),
    wranglerArgs(['wrangler', 'secret', 'list', '--format', 'json', ...(scope ? ['--config', scope.wranglerPath] : [])]),
    {
      cwd: projectDir,
      ...(scope ? { env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: scope.accountId } } : {}),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    },
  );

  return parseWranglerSecretNames(output);
}
