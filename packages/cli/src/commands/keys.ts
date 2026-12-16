import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { wranglerArgs, wranglerCommand } from '../lib/wrangler.js';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { raiseCliError } from '../lib/agent-contract.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import { listWranglerSecretNames } from '../lib/wrangler-secrets.js';

/**
 * `npm run flarebase -- keys` — Manage Service Keys.
 *
 * - `keys list`   — Show current Service Key (masked)
 * - `keys rotate` — Rotate the root Service Key secret immediately
 */

/** Generate a cryptographically secure 64-character hex key */
export function generateServiceKey(): string {
  return randomBytes(32).toString('hex');
}

/** Mask a key for display: show prefix + last 4 chars */
export function maskKey(key: string): string {
  if (key.length <= 8) return '****';
  return `sk_${'*'.repeat(12)}${key.slice(-4)}`;
}

function extractCommandFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'Command failed for an unknown reason.';
  const execError = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
  if (typeof execError.stderr === 'string' && execError.stderr.trim()) return execError.stderr.trim();
  if (Buffer.isBuffer(execError.stderr) && execError.stderr.length > 0) {
    return execError.stderr.toString('utf-8').trim();
  }
  if (typeof execError.stdout === 'string' && execError.stdout.trim()) return execError.stdout.trim();
  if (Buffer.isBuffer(execError.stdout) && execError.stdout.length > 0) {
    return execError.stdout.toString('utf-8').trim();
  }
  return error.message;
}

/** Run wrangler secret put and pipe value via stdin. Throws on failure. */
function wranglerSecretPut(name: string, value: string): void {
  execFileSync(wranglerCommand(), wranglerArgs(['wrangler', 'secret', 'put', name]), {
    input: value,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** Read .flarebase/secrets.json or return null */
function readSecretsJson(projectDir: string): Record<string, string> | null {
  const secretsPath = join(projectDir, '.flarebase', 'secrets.json');
  try {
    const raw = readFileSync(secretsPath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readSecretsJsonStrict(projectDir: string): Record<string, string> | null {
  const secretsPath = join(projectDir, '.flarebase', 'secrets.json');
  let raw: string;
  try {
    raw = readFileSync(secretsPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected .flarebase/secrets.json to contain a JSON object.');
  }
  return parsed as Record<string, string>;
}

/** Write .flarebase/secrets.json (creates directory if needed, atomic chmod 0o600) */
function writeSecretsJson(projectDir: string, data: Record<string, string>): void {
  const flarebaseDir = join(projectDir, '.flarebase');
  if (!existsSync(flarebaseDir)) {
    mkdirSync(flarebaseDir, { recursive: true });
  }
  const secretsPath = join(flarebaseDir, 'secrets.json');
  const tmpPath = `${secretsPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, secretsPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures for transient temp files.
    }
    throw error;
  }
}

/** Exported for testing */
export const _internals = { readSecretsJson, readSecretsJsonStrict, writeSecretsJson };

export const keysCommand = new Command('keys')
  .description('Manage Service Keys');

keysCommand
  .command('list')
  .description('List Service Key (masked)')
  .action(async () => {
    const projectDir = process.cwd();

    // Try to read from .flarebase/secrets.json for local info
    const secrets = readSecretsJson(projectDir);
    if (secrets?.SERVICE_KEY) {
      const createdAt = secrets.SERVICE_KEY_CREATED_AT;
      const updatedAt = secrets.SERVICE_KEY_UPDATED_AT;

      if (isJson()) {
        console.log(JSON.stringify({
          status: 'success',
          serviceKey: {
            configured: true,
            source: 'local',
            masked: maskKey(secrets.SERVICE_KEY),
            ...(createdAt ? { createdAt } : {}),
            ...(updatedAt ? { updatedAt } : {}),
          },
        }));
        return;
      }

      console.log(chalk.blue('🔑 Service Key:'));
      console.log();
      console.log(chalk.green('  ✓ SERVICE_KEY:'), maskKey(secrets.SERVICE_KEY));

      if (createdAt) {
        const createdDate = new Date(createdAt);
        if (!isNaN(createdDate.getTime())) {
          console.log(chalk.dim(`    Created: ${createdDate.toISOString().slice(0, 10)}`));
        }
      }

      if (updatedAt) {
        const updatedDate = new Date(updatedAt);
        if (!isNaN(updatedDate.getTime())) {
          console.log(chalk.dim(`    Updated: ${updatedDate.toISOString().slice(0, 10)}`));
        }
      }
      return;
    }

    try {
      const secretNames = listWranglerSecretNames(projectDir);
      const configured = secretNames.has('SERVICE_KEY');

      if (isJson()) {
        console.log(JSON.stringify({
          status: 'success',
          serviceKey: {
            configured,
            source: 'cloudflare',
          },
        }));
        return;
      }

      console.log(chalk.blue('🔑 Service Key:'));
      console.log();
      console.log(chalk.dim('  .flarebase/secrets.json not found — checking via Wrangler...'));
      console.log();
      if (configured) {
        console.log(chalk.green('  ✓ SERVICE_KEY is configured (Cloudflare).'));
      } else {
        console.log(chalk.yellow('  ⚠ SERVICE_KEY not found.'));
        console.log(
          chalk.dim('    Run `npm run flarebase -- deploy` to auto-generate or `npm run flarebase -- keys rotate` to create.'),
        );
      }
    } catch (error) {
      raiseCliError({
        code: 'service_key_lookup_failed',
        message: extractCommandFailure(error),
        hint: 'Check your Wrangler login and project configuration, then retry.',
      });
    }
  });

keysCommand
  .command('rotate')
  .description('Rotate Service Key immediately')
  .option('--reveal', 'Print the full Service Key instead of a masked value')
  .option('--show', 'Alias for --reveal')
  .action(async (options: { reveal?: boolean; show?: boolean }) => {
    const reveal = !!(options.reveal || options.show);
    const projectDir = process.cwd();
    const newKey = generateServiceKey();
    const rotatedAt = new Date().toISOString();

    if (!isQuiet()) {
      console.log(chalk.blue('🔄 Rotating Service Key...'));
      console.log();
    }

    // Step 1: Read current key from .flarebase/secrets.json (fail loudly if malformed)
    let secrets: Record<string, string> | null;
    try {
      secrets = readSecretsJsonStrict(projectDir);
    } catch (error) {
      raiseCliError({
        code: 'secrets_json_invalid',
        message: `Failed to read .flarebase/secrets.json: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Fix or restore .flarebase/secrets.json before rotating secrets so existing keys are not silently dropped.',
      });
    }
    const warnings: string[] = [];
    if (!secrets?.SERVICE_KEY && !isQuiet()) {
      console.log(chalk.yellow('  ⚠ .flarebase/secrets.json not found or no current key.'));
      console.log(chalk.yellow('    Proceeding with immediate replacement.'));
      console.log();
    }

    if (!isQuiet()) {
      console.log(chalk.dim('  Step 2/2: Setting new SERVICE_KEY...'));
    }
    try {
      wranglerSecretPut('SERVICE_KEY', newKey);
    } catch (error) {
      raiseCliError({
        code: 'service_key_rotation_failed',
        message: extractCommandFailure(error),
        hint: 'Check your Wrangler login and ensure the target Worker is available before retrying.',
      });
    }

    // Step 2: Update .flarebase/secrets.json
    if (!isQuiet()) {
      console.log(chalk.dim('  Updating .flarebase/secrets.json...'));
    }
    try {
      const updated: Record<string, string> = { ...secrets };
      updated.SERVICE_KEY = newKey;
      if (!updated.SERVICE_KEY_CREATED_AT) {
        updated.SERVICE_KEY_CREATED_AT = rotatedAt;
      }
      updated.SERVICE_KEY_UPDATED_AT = rotatedAt;
      writeSecretsJson(projectDir, updated);
      if (!isQuiet()) {
        console.log(chalk.dim('  Saved to .flarebase/secrets.json'));
      }
    } catch (err) {
      warnings.push(`Failed to update secrets.json: ${(err as Error).message}`);
      if (!isQuiet()) {
        console.log(chalk.yellow(`  ⚠ Failed to update secrets.json: ${(err as Error).message}`));
        console.log(chalk.yellow('    Key was rotated on Cloudflare but local secrets.json not updated.'));
      }
    }

    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        serviceKey: {
          masked: maskKey(newKey),
          // Only include the raw secret when explicitly requested.
          ...(reveal ? { value: newKey } : {}),
          rotatedAt,
          localSecretsUpdated: warnings.length === 0,
        },
        warnings,
      }));
      return;
    }

    console.log();
    console.log(chalk.green('✅ Service Key rotated.'));
    console.log(chalk.dim('  New key:'), maskKey(newKey));
    if (reveal) {
      console.log(chalk.dim('  Full key (save securely):'), newKey);
    } else {
      console.log(chalk.dim('  Re-run with --reveal to print the full key.'));
    }
    console.log(chalk.dim('  The full key is stored in .flarebase/secrets.json.'));
  });

keysCommand
  .command('rotate-jwt')
  .description('Rotate JWT signing secrets with 28d grace period')
  .action(async () => {
    const projectDir = process.cwd();
    const rotatedAt = new Date().toISOString();

    if (!isQuiet()) {
      console.log(chalk.blue('🔑 Rotating JWT signing secrets (user + admin)...'));
      console.log();
    }

    let secrets: Record<string, string>;
    try {
      secrets = readSecretsJsonStrict(projectDir) ?? {};
    } catch (error) {
      raiseCliError({
        code: 'secrets_json_invalid',
        message: `Failed to read .flarebase/secrets.json: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Fix or restore .flarebase/secrets.json before rotating JWT secrets so prior secrets and grace-period keys are preserved.',
      });
    }
    const warnings: string[] = [];
    const updated: Record<string, string> = { ...secrets };

    // ─── User JWT ───
    const currentUserSecret = secrets.JWT_USER_SECRET;
    const newUserSecret = randomBytes(32).toString('hex');

    if (!isQuiet()) {
      console.log(chalk.dim('  [User JWT] Saving current secret as JWT_USER_SECRET_OLD...'));
    }
    if (currentUserSecret) {
      try {
        wranglerSecretPut('JWT_USER_SECRET_OLD', currentUserSecret);
        wranglerSecretPut('JWT_USER_SECRET_OLD_AT', rotatedAt);
      } catch (error) {
        raiseCliError({
          code: 'jwt_user_secret_rotation_failed',
          message: extractCommandFailure(error),
          hint: 'Check your Wrangler login and ensure the target Worker is available before retrying.',
        });
      }
    } else if (!isQuiet()) {
      console.log(chalk.yellow('  ⚠ No existing JWT_USER_SECRET — immediate replacement.'));
    }
    if (!isQuiet()) {
      console.log(chalk.dim('  [User JWT] Setting new JWT_USER_SECRET...'));
    }
    try {
      wranglerSecretPut('JWT_USER_SECRET', newUserSecret);
    } catch (error) {
      raiseCliError({
        code: 'jwt_user_secret_rotation_failed',
        message: extractCommandFailure(error),
        hint: 'Check your Wrangler login and ensure the target Worker is available before retrying.',
      });
    }

    updated.JWT_USER_SECRET = newUserSecret;
    if (currentUserSecret) {
      updated.JWT_USER_SECRET_OLD = currentUserSecret;
      updated.JWT_USER_SECRET_OLD_AT = rotatedAt;
    }
    try {
      writeSecretsJson(projectDir, updated);
    } catch (err) {
      warnings.push(`Failed to save user JWT secret incrementally to secrets.json: ${(err as Error).message}`);
      if (!isQuiet()) {
        console.log(chalk.yellow(`  ⚠ Failed to save user JWT secret to secrets.json: ${(err as Error).message}`));
      }
    }

    // ─── Admin JWT ───
    const currentAdminSecret = secrets.JWT_ADMIN_SECRET;
    const newAdminSecret = randomBytes(32).toString('hex');

    if (!isQuiet()) {
      console.log(chalk.dim('  [Admin JWT] Saving current secret as JWT_ADMIN_SECRET_OLD...'));
    }
    if (currentAdminSecret) {
      try {
        wranglerSecretPut('JWT_ADMIN_SECRET_OLD', currentAdminSecret);
        wranglerSecretPut('JWT_ADMIN_SECRET_OLD_AT', rotatedAt);
      } catch (error) {
        raiseCliError({
          code: 'jwt_admin_secret_rotation_failed',
          message: extractCommandFailure(error),
          hint: 'Check your Wrangler login and ensure the target Worker is available before retrying.',
        });
      }
    }
    if (!isQuiet()) {
      console.log(chalk.dim('  [Admin JWT] Setting new JWT_ADMIN_SECRET...'));
    }
    try {
      wranglerSecretPut('JWT_ADMIN_SECRET', newAdminSecret);
    } catch (error) {
      raiseCliError({
        code: 'jwt_admin_secret_rotation_failed',
        message: extractCommandFailure(error),
        hint: 'Check your Wrangler login and ensure the target Worker is available before retrying.',
      });
    }

    // ─── Update secrets.json ───
    if (!isQuiet()) {
      console.log(chalk.dim('  Updating .flarebase/secrets.json...'));
    }
    try {
      updated.JWT_ADMIN_SECRET = newAdminSecret;
      if (currentAdminSecret) {
        updated.JWT_ADMIN_SECRET_OLD = currentAdminSecret;
        updated.JWT_ADMIN_SECRET_OLD_AT = rotatedAt;
      }
      writeSecretsJson(projectDir, updated);
      if (!isQuiet()) {
        console.log(chalk.dim('  Saved to .flarebase/secrets.json'));
      }
    } catch (err) {
      warnings.push(`Failed to update secrets.json: ${(err as Error).message}`);
      if (!isQuiet()) {
        console.log(chalk.yellow(`  ⚠ Failed to update secrets.json: ${(err as Error).message}`));
      }
    }

    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        jwtSecrets: {
          rotatedAt,
          gracePeriodDays: 28,
          redeployRequired: true,
          localSecretsUpdated: warnings.length === 0,
        },
        warnings,
      }));
      return;
    }

    console.log();
    console.log(chalk.green('✅ JWT secrets rotated with 28d grace period.'));
    console.log(chalk.dim('  Previous secrets remain valid for 28 days (Refresh Token TTL).'));
    console.log(chalk.dim('  Access Tokens (15m TTL) expire naturally — no grace period needed.'));
    console.log(chalk.yellow('  ⚠ Redeploy required: npm run flarebase -- deploy'));
  });
