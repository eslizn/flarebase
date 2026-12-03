/**
 * Safe config loading — evaluates flarebase.config.ts without shell injection risk.
 *
 * Uses execFileSync (no shell) + temp script file with JSON.stringify'd paths
 * to prevent command injection via malicious file paths.
 *
 * Evaluate with tsx, falling back only to an equivalent esbuild + Node evaluation.
 */

import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBundleWithEsbuild, execTsxSync } from './node-tools.js';
import { ensureProjectSharedPackageLink } from './runtime-scaffold.js';

/**
 * Extract the config JSON from stdout, ignoring any noise before the sentinel.
 * This prevents console.log in user config files or imported modules from
 * corrupting the JSON output.
 */
function extractConfigFromOutput(raw: string, sentinel: string): string {
  const idx = raw.lastIndexOf(sentinel);
  if (idx === -1) {
    // Fallback: try parsing the last non-empty line (legacy behavior)
    const lines = raw.trim().split('\n');
    return lines[lines.length - 1];
  }
  return raw.slice(idx + sentinel.length);
}

function firstUsefulLine(value: string): string | null {
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;
  return (
    lines.find((line) => line.startsWith('Error:')) ??
    lines.find((line) => /^Transform failed|^Build failed/.test(line)) ??
    lines[0]
  );
}

function summarizeLoadConfigError(error: unknown): string {
  const baseMessage = error instanceof Error ? error.message.split('\n')[0] : String(error);
  if (!error || typeof error !== 'object') return baseMessage;

  const stderr =
    typeof (error as { stderr?: unknown }).stderr === 'string'
      ? (error as { stderr: string }).stderr
      : '';
  const stdout =
    typeof (error as { stdout?: unknown }).stdout === 'string'
      ? (error as { stdout: string }).stdout
      : '';

  const detail = firstUsefulLine(stderr) ?? firstUsefulLine(stdout);
  if (!detail || baseMessage.includes(detail)) return baseMessage;
  return `${baseMessage} | ${detail}`;
}

/**
 * Safely evaluate flarebase.config.ts via tsx and return the config as a plain object.
 * Falls back to esbuild; never invents a partial config by parsing source text.
 *
 * @param configPath - Absolute or relative path to the config file
 * @param cwd - Working directory for evaluation
 * @param options.stripFunctions - Remove function values (default: true)
 */
export function loadConfigSafe(
  configPath: string,
  cwd: string,
  options?: {
    stripFunctions?: boolean;
    /** Exact environment exposed to config evaluation subprocesses. */
    env?: NodeJS.ProcessEnv;
  },
): Record<string, unknown> {
  const stripFns = options?.stripFunctions !== false;
  const absPath = resolve(cwd, configPath);
  const configUrl = pathToFileURL(absPath).href;
  const tmpDir = join(cwd, '.flarebase');
  mkdirSync(tmpDir, { recursive: true });
  ensureProjectSharedPackageLink(cwd);
  let tsxError: string | null = null;
  let esbuildError: string | null = null;

  // Strategy 1: tsx eval via temp script (safest, most accurate)
  //
  // Uses a unique sentinel prefix so we can reliably extract the JSON config
  // even if imported modules write to stdout (e.g. console.log in dependencies).
  try {
    const tmpScript = join(tmpDir, '_config_eval.mjs');
    const sentinel = '__FLAREBASE_CONFIG_JSON__';
    const replacer = stripFns
      ? `(_, v) => typeof v === 'function' ? '__FLAREBASE_FUNCTION__' : v`
      : `undefined`;
    const code = [
      `const p = ${JSON.stringify(configUrl)};`,
      `const mod = await import(p);`,
      `const c = mod.default ?? mod;`,
      `process.stdout.write(${JSON.stringify(sentinel)} + JSON.stringify(c, ${replacer}));`,
    ].join('\n');

    writeFileSync(tmpScript, code, 'utf-8');
    try {
      const raw = execTsxSync([tmpScript], {
        cwd,
        encoding: 'utf-8',
        timeout: 15000,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(options?.env ? { env: options.env } : {}),
      });
      const result = extractConfigFromOutput(raw, sentinel);
      return JSON.parse(result);
    } finally {
      try {
        unlinkSync(tmpScript);
      } catch {
        /* cleanup non-fatal */
      }
    }
  } catch (err) {
    tsxError = summarizeLoadConfigError(err);
    // tsx not available or config error — fall through
  }

  // Strategy 2: esbuild bundle + node eval
  try {
    const tmpBundle = join(tmpDir, '_config_eval_bundle.mjs');
    buildBundleWithEsbuild(absPath, tmpBundle, cwd);

    const tmpEvalScript = join(tmpDir, '_config_eval2.mjs');
    const sentinel = '__FLAREBASE_CONFIG_JSON__';
    const replacer = stripFns
      ? `(_, v) => typeof v === 'function' ? '__FLAREBASE_FUNCTION__' : v`
      : `undefined`;
    const code = [
      `const p = ${JSON.stringify(pathToFileURL(tmpBundle).href)};`,
      `const mod = await import(p);`,
      `const c = mod.default ?? mod;`,
      `process.stdout.write(${JSON.stringify(sentinel)} + JSON.stringify(c, ${replacer}));`,
    ].join('\n');
    writeFileSync(tmpEvalScript, code, 'utf-8');

    try {
      const raw = execFileSync(process.execPath, [tmpEvalScript], {
        cwd,
        encoding: 'utf-8',
        timeout: 10000,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(options?.env ? { env: options.env } : {}),
      });
      const result = extractConfigFromOutput(raw, sentinel);
      return JSON.parse(result);
    } finally {
      try {
        unlinkSync(tmpBundle);
      } catch {
        /* cleanup non-fatal */
      }
      try {
        unlinkSync(tmpEvalScript);
      } catch {
        /* cleanup non-fatal */
      }
    }
  } catch (err) {
    esbuildError = summarizeLoadConfigError(err);
  }

  const messages = [tsxError, esbuildError].filter((message): message is string => Boolean(message));
  const detail = messages.length > 0 ? ` ${messages.join(' | ')}` : '';
  throw new Error(`Failed to fully evaluate flarebase.config.ts.${detail}`.trim());
}
