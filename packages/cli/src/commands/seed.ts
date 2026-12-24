import { Command } from 'commander';
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import { raiseCliError } from '../lib/agent-contract.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import { assertHttpUrl, fetchWithTimeout } from '../lib/fetch-with-timeout.js';
import { loadConfigSafe } from '../lib/load-config.js';
import { assertSingleD1ProjectConfig } from '../lib/project-runtime.js';
import { resolveOptionalServiceKey, resolveServerUrl } from '../lib/resolve-options.js';


interface SeedRecord {
  [key: string]: unknown;
}

interface SeedData {
  [tableName: string]: SeedRecord[];
}

// The public primary-D1 batch contract permits at most 100 atomic changes.
const SEED_RESET_MAX_RECORDS = 100;

function isRetryableSeedFailure(status: number, bodyText: string): boolean {
  if (status === 429 || status >= 500) return true;
  if (status !== 404) return false;
  const normalized = bodyText.trim().toLowerCase();
  return normalized.startsWith('<!doctype html') || normalized.startsWith('<html');
}

async function createSeedRecord(
  url: string,
  headers: Record<string, string>,
  record: SeedRecord,
): Promise<{ ok: true } | { ok: false; status: number; body: string }> {
  assertHttpUrl(url, 'seed URL');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchWithTimeout(url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(record),
      });

      if (response.ok) {
        return { ok: true };
      }

      const body = await response.text();
      if (!isRetryableSeedFailure(response.status, body) || attempt === 2) {
        return { ok: false, status: response.status, body };
      }
    } catch (error) {
      if (attempt === 2) {
        throw error;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1000));
  }

  return { ok: false, status: 500, body: 'Seed retry loop exhausted.' };
}

async function resetSeedTable(url: string, headers: Record<string, string>): Promise<void> {
  assertHttpUrl(url, 'seed URL');
  // Preserve the normal read authorization boundary before sending explicit
  // IDs to the atomic batch endpoint, which separately checks delete Rules.
  const query = new URLSearchParams({
    limit: String(SEED_RESET_MAX_RECORDS),
    fields: 'id',
    includeTotal: 'true',
  });
  const response = await fetchWithTimeout(`${url}?${query}`, { headers, redirect: 'error' });
  if (!response.ok) throw new Error(`Could not list seed records (HTTP ${response.status}).`);
  const listing: unknown = await response.json();
  if (!listing || typeof listing !== 'object' || !('items' in listing) || !Array.isArray(listing.items)
    || !('total' in listing) || typeof listing.total !== 'number' || !Number.isSafeInteger(listing.total)
    || listing.total < 0) {
    throw new Error('The primary table did not supply an exact visible record count.');
  }
  if (listing.total > SEED_RESET_MAX_RECORDS) {
    throw new Error(`A seed reset accepts up to ${SEED_RESET_MAX_RECORDS} visible records per table; no reset was attempted for this table.`);
  }
  const ids = listing.items.map((record: unknown) =>
    record && typeof record === 'object' && 'id' in record && typeof record.id === 'string' ? record.id : '');
  if (ids.length !== listing.total || ids.some(id => !id) || new Set(ids).size !== ids.length) {
    throw new Error('The primary table did not return a complete list of record IDs.');
  }
  if (ids.length === 0) return;
  const deleted = await fetchWithTimeout(`${url}/batch`, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify({ deletes: ids }),
  });
  if (!deleted.ok) throw new Error(`The atomic reset was rejected (HTTP ${deleted.status}).`);
  const result: unknown = await deleted.json();
  if (!result || typeof result !== 'object' || !('deleted' in result) || result.deleted !== ids.length) {
    throw new Error('The reset response did not confirm deletion of all requested records.');
  }
}

export const seedCommand = new Command('seed')
  .description('Load seed data into local dev server')
  .option('--file <path>', 'Path to seed data file', 'flarebase.seed.json')
  .option('--url <url>', 'Server URL (default: FLAREBASE_URL or http://localhost:8787)')
  .option('--reset', 'Atomically delete visible existing records (up to 100 per table) before seeding')
  .option('--service-key <key>', 'Service Key for authenticated requests (auto-resolve when available)')
  .action(
    async (options: {
      file: string;
      url?: string;
      reset?: boolean;
      serviceKey?: string;
    }) => {
      const cwd = process.cwd();
      const seedPath = path.resolve(cwd, options.file);
      const warnings: string[] = [];

      if (!fs.existsSync(seedPath)) {
        raiseCliError({
          code: 'seed_file_not_found',
          message: `Seed file not found: ${options.file}`,
          hint: 'Create flarebase.seed.json or rerun with --file <path>.',
        });
      }

      let seedData: SeedData;
      try {
        const content = fs.readFileSync(seedPath, 'utf-8');
        const parsed = JSON.parse(content) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Seed file root must be a JSON object mapping table names to record arrays.');
        }
        seedData = parsed as SeedData;
      } catch (err) {
        raiseCliError({
          code: 'seed_file_parse_failed',
          message: `Failed to parse seed file: ${(err as Error).message}`,
          hint: 'Ensure the seed file contains valid JSON with table names mapped to record arrays.',
        });
      }

      const sigintHandler = () => { process.exit(130); };
      process.on('SIGINT', sigintHandler);

      try {
        const configPath = ['flarebase.config.ts', 'flarebase.config.js']
          .map(name => path.join(cwd, name)).find(candidate => fs.existsSync(candidate));
        if (configPath) {
          try {
            assertSingleD1ProjectConfig(loadConfigSafe(configPath, cwd));
          } catch (err) {
            raiseCliError({
              code: 'seed_config_load_failed',
              message: (err as Error).message,
              hint: 'Fix flarebase.config.ts or use a project configured for the primary DB.',
            });
          }
        }

        const baseUrl = resolveServerUrl({ url: options.url }, false) || 'http://localhost:8787';
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };

        const serviceKey = resolveOptionalServiceKey({ serviceKey: options.serviceKey });
        if (serviceKey) {
          headers['X-FlareBase-Service-Key'] = serviceKey;
        }

        try {
          await fetchWithTimeout(`${baseUrl}/api/health`, undefined, 5000);
        } catch {
          raiseCliError({
            code: 'seed_server_unreachable',
            message: `Cannot connect to dev server at ${baseUrl}`,
            hint: 'Make sure `npm run flarebase -- dev` is running or rerun with --url <server-url>.',
          });
        }

        if (!isQuiet()) {
          console.log(`🌱 Seeding from: ${options.file}`);
          console.log(`   Server: ${baseUrl}`);
          console.log('');
        }

        let totalCreated = 0;
        let totalFailed = 0;
        const failures: Array<{ table: string; message: string }> = [];

        for (const [tableName, records] of Object.entries(seedData)) {
          if (!Array.isArray(records)) {
            const warning = `Skipping "${tableName}" - expected an array`;
            warnings.push(warning);
            if (!isQuiet()) {
              console.warn(chalk.yellow('⚠'), warning);
            }
            continue;
          }

          const tableUrl = `${baseUrl}/api/db/tables/${encodeURIComponent(tableName)}`;
          if (options.reset) {
            if (!isQuiet()) console.log(`   🗑️  Resetting "${tableName}"...`);
            try {
              await resetSeedTable(tableUrl, headers);
            } catch (error) {
              raiseCliError({
                code: 'seed_reset_failed',
                message: `Cannot seed "${tableName}" after a failed reset: ${(error as Error).message}`,
                hint: 'Verify the target DB, table Rules and Service Key, then rerun after checking earlier tables.',
                details: { table: tableName, created: totalCreated, failed: totalFailed, warnings, failures },
              });
            }
          }

          if (!isQuiet()) {
            console.log(`   📝 Seeding "${tableName}" — ${records.length} records`);
          }

          for (const record of records) {
            try {
              const res = await createSeedRecord(
                tableUrl,
                headers,
                record,
              );

              if (res.ok) {
                totalCreated++;
              } else {
                totalFailed++;
                const message = `Failed to create record in "${tableName}": ${res.status} ${res.body.substring(0, 100)}`;
                failures.push({ table: tableName, message });
                if (!isQuiet()) {
                  console.warn('  ', chalk.yellow('⚠'), message);
                }
              }
            } catch (err) {
              totalFailed++;
              const message = `Network error for "${tableName}": ${(err as Error).message}`;
              failures.push({ table: tableName, message });
              if (!isQuiet()) {
                console.warn('  ', chalk.yellow('⚠'), message);
              }
            }
          }
        }

        if (totalFailed > 0) {
          raiseCliError({
            code: 'seed_partial_failure',
            message: `Seeding completed with ${totalFailed} failed record(s).`,
            hint: 'Inspect the failing tables, fix the data or schema mismatch, and rerun the seed command.',
            details: {
              created: totalCreated,
              failed: totalFailed,
              warnings,
              failures,
            },
          });
        }

        if (isJson()) {
          console.log(JSON.stringify({
            status: 'success',
            file: seedPath,
            serverUrl: baseUrl,
            created: totalCreated,
            failed: totalFailed,
            warnings,
          }));
          return;
        }

        console.log('');
        console.log(chalk.green('✅'), `Seeding complete: ${totalCreated} created, ${totalFailed} failed`);
      } finally {
        process.off('SIGINT', sigintHandler);
      }
    },
  );
