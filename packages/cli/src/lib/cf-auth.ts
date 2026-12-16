import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { raiseCliError, raiseNeedsUserAction } from './agent-contract.js';
import { isJson, isNonInteractive, isQuiet } from './cli-context.js';
import { buildDefaultWranglerToml, deriveProjectSlug } from './runtime-scaffold.js';
import { wranglerArgs, wranglerCommand, wranglerHint } from './wrangler.js';

// ─── Types ───

export interface CloudflareAuth {
  accountId: string;
  accountName: string;
  authMethod: 'oauth' | 'api_token';
}

export interface CloudflareAccount {
  name: string;
  id: string;
}

// ─── Public API ───

/**
 * Full Auth Gate: check auth → login if needed → extract account_id.
 * Returns CloudflareAuth or exits the process on failure.
 *
 * Resolution order for account_id:
 *   1. CLOUDFLARE_ACCOUNT_ID env var
 *   2. .flarebase/cloudflare.json cache
 *   3. wrangler.toml account_id field
 *   4. wrangler whoami output
 */
export async function ensureCloudflareAuth(
  projectDir: string,
  isTTY: boolean,
): Promise<CloudflareAuth> {
  if (!isQuiet()) {
    console.log(chalk.blue('☁️  Checking Cloudflare authentication...'));
  }

  // 1. Check existing auth
  let auth = checkWranglerAuth(projectDir);

  if (auth) {
    if (!isQuiet()) {
      console.log(
        chalk.green('✓'),
        `Authenticated as ${chalk.cyan(auth.accountName)} (${auth.accountId.slice(0, 8)}...)`,
      );
    }
    return auth;
  }

  // 2. Not authenticated
  if (!isTTY || isNonInteractive() || isJson()) {
    raiseNeedsUserAction({
      code: 'cloudflare_login_required',
      message: 'Cloudflare authentication is required before this command can continue.',
      hint: 'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for automation, or complete a one-time wrangler login.',
      action: {
        type: 'open_browser',
        title: 'Cloudflare Login',
        message: 'This step opens the Cloudflare OAuth flow in a browser and requires the user to finish sign-in.',
        command: wranglerHint(['wrangler', 'login']),
        instructions: [
          'Run the login command in an interactive terminal, or provide CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID.',
          'After authentication succeeds, rerun the original FlareBase command.',
        ],
      },
    });
  }

  // 3. Interactive: auto-trigger login
  if (!isQuiet()) {
    console.log(chalk.yellow('⚠'), 'Not authenticated with Cloudflare.');
    console.log();
  }
  const success = triggerWranglerLogin(projectDir);

  if (!success) {
    raiseCliError({
      code: 'cloudflare_login_failed',
      message: 'Cloudflare login failed.',
      hint: `Try running \`${wranglerHint(['wrangler', 'login'])}\` manually in an interactive terminal, then rerun the FlareBase command.`,
    });
  }

  // 4. Re-check auth after login
  auth = checkWranglerAuth(projectDir);
  if (!auth) {
    raiseCliError({
      code: 'cloudflare_account_resolution_failed',
      message: 'Authentication completed but account info could not be resolved.',
      hint: `Run \`${wranglerHint(['wrangler', 'whoami'])}\` to verify the active account, then retry.`,
    });
  }

  if (!isQuiet()) {
    console.log(
      chalk.green('✓'),
      `Authenticated as ${chalk.cyan(auth.accountName)} (${auth.accountId.slice(0, 8)}...)`,
    );
  }

  // 5. Cache for future runs
  saveCachedAccountId(projectDir, auth.accountId, auth.accountName);

  return auth;
}

/**
 * Check if user is authenticated via `wrangler whoami`.
 * Returns parsed account info or null if not authenticated.
 *
 * Checks in order:
 *   1. CLOUDFLARE_ACCOUNT_ID env (+ verify via whoami if possible)
 *   2. Cached .flarebase/cloudflare.json
 *   3. wrangler.toml account_id
 *   4. wrangler whoami output
 */
export function checkWranglerAuth(projectDir: string): CloudflareAuth | null {
  // Quick path: env var provides account_id
  const envAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const envApiToken = process.env.CLOUDFLARE_API_TOKEN;

  if (envApiToken && envAccountId) {
    return {
      accountId: envAccountId,
      accountName: 'ENV',
      authMethod: 'api_token',
    };
  }

  // Try wrangler whoami to check actual auth status
  let whoamiOutput: string;
  try {
    whoamiOutput = execFileSync(wranglerCommand(), wranglerArgs(['wrangler', 'whoami']), {
      cwd: projectDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
  } catch {
    return null;
  }

  // Check for unauthenticated indicators
  if (
    whoamiOutput.includes('not authenticated') ||
    whoamiOutput.includes('No OAuth token') ||
    whoamiOutput.includes('no auth')
  ) {
    return null;
  }

  // Parse accounts from whoami output
  const accounts = parseWhoamiOutput(whoamiOutput);
  if (accounts.length === 0) return null;

  // Determine account_id (priority: env > cache > toml > whoami)
  let accountId = envAccountId ?? null;
  let accountName = accounts[0].name;

  if (!accountId) {
    // Check cache
    const cached = loadCachedAccountId(projectDir);
    if (cached) {
      // Verify cached id is still in the accounts list
      const match = accounts.find(a => a.id === cached);
      if (match) {
        accountId = match.id;
        accountName = match.name;
      }
    }
  }

  if (!accountId) {
    // Check wrangler.toml
    const tomlId = extractAccountIdFromToml(projectDir);
    if (tomlId) {
      const match = accounts.find(a => a.id === tomlId);
      if (match) {
        accountId = match.id;
        accountName = match.name;
      }
    }
  }

  if (!accountId) {
    // Use first account from whoami
    accountId = accounts[0].id;
    accountName = accounts[0].name;
  }

  return {
    accountId,
    accountName,
    authMethod: envApiToken ? 'api_token' : 'oauth',
  };
}

/**
 * Parse `wrangler whoami` table output to extract account names and IDs.
 *
 * Wrangler outputs a pipe-delimited table like:
 * ┌──────────────────┬──────────────────────────────────┐
 * │ Account Name     │ Account ID                       │
 * ├──────────────────┼──────────────────────────────────┤
 * │ John's Account   │ abcdef1234567890abcdef1234567890 │
 * └──────────────────┴──────────────────────────────────┘
 */
export function parseWhoamiOutput(output: string): CloudflareAccount[] {
  const accounts: CloudflareAccount[] = [];
  const lines = output.split('\n');

  for (const line of lines) {
    // Match 32-char hex strings (Cloudflare account IDs)
    const idMatch = line.match(/([0-9a-f]{32})/);
    if (!idMatch) continue;

    // Extract account name from the same row (pipe-delimited)
    const parts = line.split('│').map(s => s.trim()).filter(Boolean);
    const name = parts.length >= 2 ? parts[0] : 'Unknown';

    accounts.push({ name, id: idMatch[1] });
  }

  return accounts;
}

/**
 * Trigger `wrangler login` (browser OAuth flow).
 * Only works in interactive terminals. Blocks until complete.
 */
export function triggerWranglerLogin(projectDir: string): boolean {
  console.log(chalk.blue('🔐 Opening Cloudflare login in browser...'));
  console.log(chalk.dim('  This opens Cloudflare OAuth in your browser and requires the user to finish sign-in.'));
  console.log(chalk.dim('  Return to the terminal after the browser flow completes.'));
  console.log();

  try {
    execFileSync(wranglerCommand(), wranglerArgs(['wrangler', 'login']), {
      cwd: projectDir,
      stdio: 'inherit',
      timeout: 120000, // 2 minute timeout for browser auth
    });
    console.log();
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure wrangler.toml exists at project root with account_id.
 * - If exists: inject/update account_id
 * - If missing: create minimal template
 *
 * Returns the path to wrangler.toml.
 */
export function ensureWranglerToml(projectDir: string, accountId: string): string {
  const wranglerPath = join(projectDir, 'wrangler.toml');

  if (existsSync(wranglerPath)) {
    const raw = readFileSync(wranglerPath, 'utf-8');
    const newline = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    let replacedAccountId = false;
    let inTopLevel = true;

    for (let i = 0; i < lines.length; i++) {
      const stripped = lines[i]!.replace(/#.*$/, '').trim();
      if (!stripped) continue;
      if (/^\[/.test(stripped)) {
        inTopLevel = false;
        continue;
      }
      if (!inTopLevel) continue;
      if (/^account_id\s*=\s*(?:"[^"\n]*"|'[^'\n]*')\s*$/.test(stripped)) {
        const leading = lines[i]!.match(/^\s*/)?.[0] ?? '';
        lines[i] = `${leading}account_id = ${JSON.stringify(accountId)}`;
        replacedAccountId = true;
        break;
      }
    }

    let content: string;
    if (replacedAccountId) {
      content = lines.join(newline);
    } else {
      const nameIdx = lines.findIndex((line) => /^\s*name\s*=\s*(?:"[^"\n]*"|'[^'\n]*')/.test(line.replace(/#.*$/, '')));
      if (nameIdx >= 0) {
        lines.splice(nameIdx + 1, 0, `account_id = ${JSON.stringify(accountId)}`);
        content = lines.join(newline);
      } else {
        content = `account_id = ${JSON.stringify(accountId)}${newline}${raw}`;
      }
    }

    writeFileSync(wranglerPath, content, 'utf-8');
    if (!isQuiet()) {
      console.log(chalk.green('✓'), 'wrangler.toml updated with account_id');
    }
    return wranglerPath;
  }

  // No wrangler.toml — create minimal template
  const template = buildDefaultWranglerToml(accountId, deriveProjectSlug(projectDir))
    .replace(/^id = "local"$/m, 'id = "placeholder"');

  writeFileSync(wranglerPath, template, 'utf-8');
  if (!isQuiet()) {
    console.log(chalk.green('✓'), 'wrangler.toml created with account_id');
  }
  return wranglerPath;
}

/**
 * Load cached account_id from .flarebase/cloudflare.json.
 */
export function loadCachedAccountId(projectDir: string): string | null {
  const cachePath = join(projectDir, '.flarebase', 'cloudflare.json');
  if (!existsSync(cachePath)) return null;

  try {
    const data = JSON.parse(readFileSync(cachePath, 'utf-8'));
    return data.accountId ?? null;
  } catch {
    return null;
  }
}

/**
 * Save account_id to .flarebase/cloudflare.json.
 */
export function saveCachedAccountId(
  projectDir: string,
  accountId: string,
  accountName: string,
): void {
  const flarebaseDir = join(projectDir, '.flarebase');
  const cachePath = join(flarebaseDir, 'cloudflare.json');

  if (!existsSync(flarebaseDir)) {
    mkdirSync(flarebaseDir, { recursive: true });
  }

  const payload = JSON.stringify({ accountId, accountName, updatedAt: new Date().toISOString() }, null, 2);
  const tmpPath = `${cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, cachePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures for transient temp files.
    }
    throw error;
  }
}

// ─── API Token Resolution ───

/**
 * Locate the wrangler config directory (varies by platform).
 */
function getWranglerConfigDir(): string {
  const legacyDir = join(homedir(), '.wrangler');
  if (existsSync(legacyDir)) return legacyDir;

  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Preferences', '.wrangler');
  }

  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), '.wrangler');
}

/**
 * Read the OAuth token from wrangler's local config file.
 */
export function readWranglerOauthToken(): string | null {
  const environment = process.env.CLOUDFLARE_API_ENVIRONMENT === 'staging'
    ? 'staging'
    : 'default';
  const authConfigPath = join(getWranglerConfigDir(), 'config', `${environment}.toml`);
  if (!existsSync(authConfigPath)) return null;

  const raw = readFileSync(authConfigPath, 'utf-8');
  const oauthMatch = raw.match(/^oauth_token\s*=\s*"([^"]+)"/m);
  return oauthMatch?.[1] ?? null;
}

/**
 * Resolve a Cloudflare API token from env var or wrangler OAuth login.
 * Used by deploy (to store as Worker secret) and realtime provisioning.
 */
export function resolveApiToken(): { token: string; source: 'env' | 'wrangler_oauth' } {
  if (process.env.CLOUDFLARE_API_TOKEN) {
    return { token: process.env.CLOUDFLARE_API_TOKEN, source: 'env' };
  }

  const wranglerOauthToken = readWranglerOauthToken();
  if (wranglerOauthToken) {
    return { token: wranglerOauthToken, source: 'wrangler_oauth' };
  }

  throw new Error(
    'Could not resolve a Cloudflare API token. Set CLOUDFLARE_API_TOKEN or complete a wrangler login.',
  );
}

// ─── Internal Helpers ───

/**
 * Extract account_id from wrangler.toml.
 */
function extractAccountIdFromToml(projectDir: string): string | null {
  const wranglerPath = join(projectDir, 'wrangler.toml');
  if (!existsSync(wranglerPath)) return null;

  const lines = readFileSync(wranglerPath, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const stripped = line.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    if (/^\[/.test(stripped)) break;
    const match = stripped.match(/^account_id\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*$/);
    if (match) return match[1] ?? match[2] ?? null;
  }
  return null;
}
