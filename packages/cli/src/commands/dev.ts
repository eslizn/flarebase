import { Command, CommanderError } from 'commander';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import {
  chmodSync,
  existsSync,
  watch,
  readFileSync,
  unlinkSync,
  readdirSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  promises as fsPromises,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, relative, resolve, join } from 'node:path';
import chalk from 'chalk';
import { resolveDatabaseTables, validateAdminConfig, type FlareBaseConfig, type PluginInstance } from '@flarebase/shared';
import { loadConfigSafe } from '../lib/load-config.js';
import { resolveRateLimitBindings } from '../lib/rate-limit-bindings.js';
import { readExplicitEnvFile } from '../lib/env-file.js';
import { upsertEnvFile } from '../lib/local-secrets.js';
import {
  prepareWranglerDevTool,
} from '../lib/runtime-scaffold.js';
import { assertSingleD1ProjectConfig, resolveLocalDevBindings } from '../lib/project-runtime.js';
import { acquirePrimaryD1StateLease, claimPrimaryD1State, planLocalTableStorage, resetPrimaryD1State } from '../lib/local-d1-state.js';
import {
  generateFunctionRegistry,
  scanFunctions,
  validateRouteNames,
} from '../lib/function-registry.js';
import {
  generateTempWranglerToml,
  RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS,
} from '../lib/deploy-shared.js';
import { isCliStructuredError, raiseCliError } from '../lib/agent-contract.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import { syncAppBundle, syncAppBundleFunctions } from '../lib/app-bundle.js';

const DEFAULT_DEV_PORT = 8787;
const DEFAULT_WRANGLER_INSPECTOR_PORT = 9231;
const MANAGED_AUTH_ENV_KEYS = ['FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS'];
const MANAGED_AUTH_ENV_PREFIXES = ['FLAREBASE_OAUTH_', 'FLAREBASE_OIDC_'];
const DEV_CONFIG_ENV_ALLOWLIST_KEY = 'FLAREBASE_CONFIG_ENV_ALLOWLIST';
const DEV_CONFIG_ENV_DEFAULT_KEYS = new Set(['NODE_ENV', 'JWT_USER_SECRET', 'JWT_ADMIN_SECRET', 'SERVICE_KEY']);
const DEV_CONFIG_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RATE_LIMIT_PROFILE_ENV_PATTERN = /(?:^|_)RATE_LIMIT_PROFILE$/;
const PORT_SEARCH_LIMIT = 50;
const PORT_RESERVATION_STALE_GRACE_MS = 10_000;
const MAX_RECENT_WRANGLER_STDERR_LINES = 12;
const WRANGLER_EXIT_GRACE_MS = 2_500;
const WRANGLER_FORCE_KILL_GRACE_MS = 1_000;
const DEV_BUNDLE_VARS_FILENAME = '.dev.vars';
const DEV_REQUIRED_COMPATIBILITY_FLAGS = RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS;
const LOCAL_DEV_BUILD_MARKER = 'FLAREBASE_LOCAL_DEV_BUILD';
const LOCAL_DEV_BUILD_DEFINE = `${LOCAL_DEV_BUILD_MARKER}:true`;
const PORT_RESERVATION_DIR = process.env.FLAREBASE_DEV_PORT_RESERVATION_DIR
  ? resolve(process.env.FLAREBASE_DEV_PORT_RESERVATION_DIR)
  : join(tmpdir(), `flarebase-dev-port-reservations-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);

export { resolveLocalDevBindings };

function resolveDevRateLimitBindings(): ReturnType<typeof resolveRateLimitBindings> {
  // Wrangler currently prints a noisy experimental "unsafe.bindings" warning for
  // CLI-generated rate limit bindings. Local dev already enforces the in-process
  // software counter layer, so we skip the ceiling bindings here to keep startup
  // output focused on actionable problems.
  return [];
}

const activePortReservations = new Set<string>();
let portReservationCleanupRegistered = false;
const ANSI_ESCAPE_PATTERN = new RegExp(String.raw`\u001B\[[0-?]*[ -/]*[@-~]`, 'g');

type DevIsolationOption = string | boolean | undefined;

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, '');
}

function appendRecentOutputChunk(
  recentLines: string[],
  chunk: string,
  remainder = '',
): string {
  const combined = `${remainder}${stripAnsi(chunk)}`;
  const parts = combined.split(/\r?\n/);
  const nextRemainder = parts.pop() ?? '';

  for (const part of parts) {
    const line = part.trim();
    if (!line) continue;
    recentLines.push(line);
  }

  if (recentLines.length > MAX_RECENT_WRANGLER_STDERR_LINES) {
    recentLines.splice(0, recentLines.length - MAX_RECENT_WRANGLER_STDERR_LINES);
  }

  return nextRemainder;
}

function flushRecentOutputRemainder(recentLines: string[], remainder: string): void {
  const line = stripAnsi(remainder).trim();
  if (!line) return;
  recentLines.push(line);
  if (recentLines.length > MAX_RECENT_WRANGLER_STDERR_LINES) {
    recentLines.splice(0, recentLines.length - MAX_RECENT_WRANGLER_STDERR_LINES);
  }
}

function inferWranglerDevExitHint(diagnostics: string[]): string {
  const haystack = diagnostics.join('\n').toLowerCase();

  if (
    haystack.includes('eaddrinuse')
    || haystack.includes('address already in use')
    || haystack.includes('port is already in use')
  ) {
    return 'Another process is already using the selected dev or inspector port. Stop the other process, choose a different port, or rerun with --auto-port.';
  }

  if (
    haystack.includes('cannot find module')
    || haystack.includes('could not resolve')
    || haystack.includes('module not found')
    || haystack.includes('no such file or directory')
    || haystack.includes('enoent')
  ) {
    return 'A file or import referenced by the dev runtime could not be found. Check recent changes in flarebase.config.ts, config/, functions/, and wrangler.toml.';
  }

  if (
    haystack.includes('syntaxerror')
    || haystack.includes('unexpected token')
    || haystack.includes('parse error')
    || haystack.includes('failed to parse')
    || haystack.includes('toml')
  ) {
    return 'Wrangler could not parse your runtime config or source files. Check the reported file and line in flarebase.config.ts, wrangler.toml, or the generated runtime scaffold.';
  }

  if (
    haystack.includes('d1')
    && (haystack.includes('binding') || haystack.includes('database'))
  ) {
    return 'A D1 binding referenced by the local runtime is missing or mismatched. Check your database namespaces in flarebase.config.ts and the generated wrangler dev bindings.';
  }

  return 'Check the recent Wrangler stderr lines below. Common causes are config syntax errors, missing imports, or local binding mismatches.';
}

function shouldSuppressWranglerStderrLine(line: string): boolean {
  const normalized = stripAnsi(line).trim();
  if (!normalized) return false;

  return (
    /processing .*wrangler.* configuration:/i.test(normalized)
    || /"unsafe" fields are experimental and may change or break at any time\./i.test(normalized)
  );
}

function filterWranglerStderrChunkForDisplay(
  chunk: string,
  remainder = '',
): { display: string; remainder: string } {
  const combined = `${remainder}${chunk}`;
  const parts = combined.split(/\r?\n/);
  const nextRemainder = parts.pop() ?? '';
  const visibleLines = parts.filter((line) => !shouldSuppressWranglerStderrLine(line));

  return {
    display: visibleLines.length > 0 ? `${visibleLines.join('\n')}\n` : '',
    remainder: nextRemainder,
  };
}

function flushWranglerStderrDisplayRemainder(remainder: string): string {
  if (!remainder || shouldSuppressWranglerStderrLine(remainder)) return '';
  return `${remainder}\n`;
}

function isManagedAuthEnvKey(key: string): boolean {
  return MANAGED_AUTH_ENV_KEYS.includes(key)
    || MANAGED_AUTH_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function assertNoLocalDevBuildMarker(
  fileEnv: Record<string, string>,
  shellEnv: Record<string, string | undefined>,
): void {
  if (
    Object.prototype.hasOwnProperty.call(fileEnv, LOCAL_DEV_BUILD_MARKER)
    || typeof shellEnv[LOCAL_DEV_BUILD_MARKER] === 'string'
  ) {
    throw new Error(
      `${LOCAL_DEV_BUILD_MARKER} is a CLI-owned compile-time selector and cannot be set `
      + 'through --env-file or the process environment.',
    );
  }
  if (Object.hasOwn(fileEnv, 'FLAREBASE_RUNTIME_MODE') || typeof shellEnv.FLAREBASE_RUNTIME_MODE === 'string') {
    throw new Error('FLAREBASE_RUNTIME_MODE is managed by the launcher and cannot be overridden.');
  }
}

/**
 * Build the exact environment used by config evaluation and the local Worker.
 * The selected file takes precedence. Only known inputs and explicitly
 * allowlisted process keys are passed on; never copy the whole shell.
 */
function collectDevRuntimeConfigEnv(
  fileEnv: Record<string, string>,
  shellEnv: Record<string, string | undefined>,
  hasFile = false,
): Record<string, string> {
  assertNoLocalDevBuildMarker(fileEnv, shellEnv);
  const runtimeEnv = { ...fileEnv };
  const explicitAllowlist = new Set(
    (fileEnv[DEV_CONFIG_ENV_ALLOWLIST_KEY] ?? shellEnv[DEV_CONFIG_ENV_ALLOWLIST_KEY] ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter((key) => DEV_CONFIG_ENV_KEY_PATTERN.test(key)),
  );

  for (const [key, value] of Object.entries(shellEnv)) {
    if (typeof value !== 'string' || Object.prototype.hasOwnProperty.call(runtimeEnv, key)) {
      continue;
    }
    // Keep file-managed OAuth separate from any credentials inherited by the CLI.
    if (isManagedAuthEnvKey(key) && hasFile) continue;
    if (
      DEV_CONFIG_ENV_DEFAULT_KEYS.has(key)
      || isManagedAuthEnvKey(key)
      || RATE_LIMIT_PROFILE_ENV_PATTERN.test(key)
      || explicitAllowlist.has(key)
    ) {
      runtimeEnv[key] = value;
    }
  }

  return runtimeEnv;
}

function serializeDevBundleVars(values: Record<string, string>): string {
  const lines = [
    '# Auto-generated by flarebase dev. Local-only; do not package or commit.',
  ];

  for (const key of Object.keys(values).sort()) {
    if (!DEV_CONFIG_ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid development environment variable name: ${key}`);
    }
    const encoded = JSON.stringify(values[key])
      // dotenv-expand treats unescaped dollar signs as interpolation. Keep the
      // project value byte-for-byte when Wrangler reads the generated file.
      .replace(/\$/g, '\\$');
    lines.push(`${key}=${encoded}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Materialize the exact Worker bindings for local Wrangler. The file lives
 * only inside the ignored dev target, is replaced atomically on every sync so
 * removed keys cannot linger, and is never passed through command-line args.
 */
function writeDevBundleVars(
  bundleDir: string,
  values: Record<string, string>,
): string {
  assertNoLocalDevBuildMarker(values, {});
  mkdirSync(bundleDir, { recursive: true });
  const targetPath = join(bundleDir, DEV_BUNDLE_VARS_FILENAME);
  const tempPath = join(
    bundleDir,
    `${DEV_BUNDLE_VARS_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    writeFileSync(tempPath, serializeDevBundleVars(values), {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
    // Preserve the contract even on platforms/filesystems that ignore the
    // create mode during rename.
    chmodSync(targetPath, 0o600);
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      /* rename succeeded or temp cleanup is non-fatal */
    }
  }

  return targetPath;
}

function resolveWranglerDevProcessEnv(
  shellEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  assertNoLocalDevBuildMarker({}, shellEnv);
  return {
    ...shellEnv,
    // A bundle-local .dev.vars is the sole Worker env source. Force this off
    // even when the caller's shell opted into Wrangler's broad process-env
    // compatibility switch.
    CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
  };
}

interface ResolvedDevPorts {
  port: number;
  sidecarPort: number;
  inspectorPort: number;
  portChanged: boolean;
  sidecarChanged: boolean;
  inspectorChanged: boolean;
}

interface PortReservation {
  port: number;
  release: () => Promise<void>;
}

interface ReservedDevPorts extends ResolvedDevPorts {
  release: () => Promise<void>;
}

interface DevPersistence {
  persistTo: string;
  label: string;
}

interface ReserveDevPortOptions {
  strictPort?: boolean;
}

function parsePort(value: string, flagName: string): number {
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${flagName}: '${value}'. Expected a port between 1 and 65535.`);
  }
  return port;
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null || !isProcessAlive(child.pid ?? null)) {
    return true;
  }

  return new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    const timeout = setTimeout(() => {
      child.off('exit', onExit);
      resolve(child.exitCode !== null || child.signalCode !== null || !isProcessAlive(child.pid ?? null));
    }, timeoutMs);

    child.once('exit', onExit);
  });
}

async function terminateChildProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGTERM',
) : Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !isProcessAlive(child.pid ?? null)) {
    return;
  }

  if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
      await waitForChildExit(child, WRANGLER_EXIT_GRACE_MS);
      return;
    } catch {
      // Fall through to direct child termination when taskkill fails or process already exited.
    }
  } else if (typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Fall back to the direct child when the group is already gone.
    }
  }

  child.kill(signal);
  const exited = await waitForChildExit(child, WRANGLER_EXIT_GRACE_MS);
  if (exited || signal === 'SIGKILL') return;

  if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
    } catch {
      // Ignore if already exited.
    }
  } else if (typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Fall back to the direct child when the group is already gone.
    }
  }

  child.kill('SIGKILL');
  await waitForChildExit(child, WRANGLER_FORCE_KILL_GRACE_MS);
}

async function closeHttpServer(
  server: ReturnType<typeof import('node:http').createServer> | null,
): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

async function probePortHost(
  port: number,
  host: '127.0.0.1' | '::1',
): Promise<'available' | 'busy' | 'unsupported'> {
  return new Promise((resolve) => {
    const server = createServer();

    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL') {
        resolve('unsupported');
        return;
      }
      resolve('busy');
    });

    server.once('listening', () => {
      server.close((err) => {
        if (err) {
          resolve('busy');
          return;
        }
        resolve('available');
      });
    });

    server.listen({ port, host, exclusive: true });
  });
}

export async function isPortAvailable(
  port: number,
  exclude: ReadonlySet<number> = new Set(),
): Promise<boolean> {
  if (exclude.has(port)) return false;
  if (await isPortReserved(port)) return false;

  return isPortBindable(port, exclude);
}

async function isPortBindable(
  port: number,
  exclude: ReadonlySet<number> = new Set(),
): Promise<boolean> {
  if (exclude.has(port)) return false;

  const results = await Promise.all([
    probePortHost(port, '127.0.0.1'),
    probePortHost(port, '::1'),
  ]);

  return results.every((result) => result !== 'busy') && results.some((result) => result === 'available');
}

export async function findAvailablePort(
  startPort: number,
  exclude: ReadonlySet<number> = new Set(),
  maxAttempts = PORT_SEARCH_LIMIT,
): Promise<number> {
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidate = startPort + offset;
    if (candidate > 65535) break;
    if (await isPortAvailable(candidate, exclude)) return candidate;
  }

  throw new Error(
    `Could not find an available port in the range ${startPort}-${Math.min(65535, startPort + maxAttempts - 1)}.`,
  );
}

function getPortReservationPath(port: number): string {
  return join(PORT_RESERVATION_DIR, `${port}.lock`);
}

function ensurePortReservationCleanup(): void {
  if (portReservationCleanupRegistered) return;
  portReservationCleanupRegistered = true;

  process.on('exit', () => {
    for (const reservationPath of activePortReservations) {
      try {
        unlinkSync(reservationPath);
      } catch {
        // Best-effort cleanup only.
      }
    }
    activePortReservations.clear();
  });
}

function isProcessAlive(pid: number | null): boolean {
  if (!Number.isInteger(pid) || pid === null || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readReservedPid(reservationPath: string): Promise<number | null> {
  try {
    const raw = await fsPromises.readFile(reservationPath, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    return typeof parsed.pid === 'number' ? parsed.pid : null;
  } catch {
    return null;
  }
}

async function clearStalePortReservation(reservationPath: string): Promise<boolean> {
  let stats: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    stats = await fsPromises.lstat(reservationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }

  if (stats.isSymbolicLink()) {
    try {
      await fsPromises.unlink(reservationPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
  }

  const reservedPid = await readReservedPid(reservationPath);
  if (isProcessAlive(reservedPid)) return false;
  if (reservedPid === null && Date.now() - stats.mtimeMs < PORT_RESERVATION_STALE_GRACE_MS) {
    return false;
  }

  try {
    await fsPromises.unlink(reservationPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

async function isPortReserved(port: number): Promise<boolean> {
  const reservationPath = getPortReservationPath(port);

  try {
    await fsPromises.access(reservationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }

  if (await clearStalePortReservation(reservationPath)) return false;
  return true;
}

async function tryReservePort(
  port: number,
  exclude: ReadonlySet<number> = new Set(),
): Promise<PortReservation | null> {
  if (exclude.has(port)) return null;

  await fsPromises.mkdir(PORT_RESERVATION_DIR, { recursive: true, mode: 0o700 });
  ensurePortReservationCleanup();

  const reservationPath = getPortReservationPath(port);

  while (true) {
    try {
      const handle = await fsPromises.open(reservationPath, 'wx', 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            port,
            createdAt: new Date().toISOString(),
          }),
        );
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await clearStalePortReservation(reservationPath)) continue;
      return null;
    }
  }

  if (!(await isPortBindable(port, exclude))) {
    try {
      await fsPromises.unlink(reservationPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return null;
  }

  activePortReservations.add(reservationPath);
  let released = false;

  return {
    port,
    release: async () => {
      if (released) return;
      released = true;
      activePortReservations.delete(reservationPath);
      try {
        await fsPromises.unlink(reservationPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}

async function reservePort(
  port: number,
  exclude: ReadonlySet<number> = new Set(),
): Promise<PortReservation> {
  const reservation = await tryReservePort(port, exclude);
  if (reservation) return reservation;

  throw new Error(`Port ${port} is already in use or reserved by another FlareBase dev server.`);
}

export async function findAndReservePort(
  startPort: number,
  exclude: ReadonlySet<number> = new Set(),
  maxAttempts = PORT_SEARCH_LIMIT,
): Promise<PortReservation> {
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidate = startPort + offset;
    if (candidate > 65535) break;
    const reservation = await tryReservePort(candidate, exclude);
    if (reservation) return reservation;
  }

  throw new Error(
    `Could not reserve an available port in the range ${startPort}-${Math.min(65535, startPort + maxAttempts - 1)}.`,
  );
}

function sanitizeIsolationName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function resolveDevPersistence(
  projectDir: string,
  port: number,
  isolated?: DevIsolationOption,
): DevPersistence {
  if (isolated) {
    const rawName = typeof isolated === 'string' ? isolated : `port-${port}`;
    const label = sanitizeIsolationName(rawName);
    if (!label) {
      throw new Error('Invalid --isolated value. Use letters, numbers, dashes, or omit the name.');
    }
    return {
      label,
      persistTo: join(projectDir, '.flarebase', 'dev', label, 'state'),
    };
  }

  if (port === DEFAULT_DEV_PORT) {
    return { label: 'primary', persistTo: join(projectDir, '.flarebase', 'dev', 'primary-state') };
  }

  return {
    label: `port-${port}`,
    persistTo: join(projectDir, '.flarebase', 'dev', `port-${port}`, 'state'),
  };
}

export async function resolveDevPorts(preferredPort: number): Promise<ResolvedDevPorts> {
  const port = await findAvailablePort(preferredPort);
  const sidecarPort = await findAvailablePort(port + 1, new Set([port]));
  const inspectorPort = await findAvailablePort(
    DEFAULT_WRANGLER_INSPECTOR_PORT,
    new Set([port, sidecarPort]),
  );

  return {
    port,
    sidecarPort,
    inspectorPort,
    portChanged: port !== preferredPort,
    sidecarChanged: sidecarPort !== port + 1,
    inspectorChanged: inspectorPort !== DEFAULT_WRANGLER_INSPECTOR_PORT,
  };
}

export async function reserveDevPorts(
  preferredPort: number,
  preferredInspectorPort?: number,
  options: ReserveDevPortOptions = {},
): Promise<ReservedDevPorts> {
  const reservations: PortReservation[] = [];

  try {
    const portReservation = options.strictPort
      ? await reservePort(preferredPort)
      : await findAndReservePort(preferredPort);
    reservations.push(portReservation);

    const sidecarReservation = await findAndReservePort(
      portReservation.port + 1,
      new Set([portReservation.port]),
    );
    reservations.push(sidecarReservation);

    const inspectorReservation = preferredInspectorPort !== undefined
      ? await reservePort(preferredInspectorPort, new Set([portReservation.port, sidecarReservation.port]))
      : await findAndReservePort(
        DEFAULT_WRANGLER_INSPECTOR_PORT,
        new Set([portReservation.port, sidecarReservation.port]),
      );
    reservations.push(inspectorReservation);

    return {
      port: portReservation.port,
      sidecarPort: sidecarReservation.port,
      inspectorPort: inspectorReservation.port,
      portChanged: portReservation.port !== preferredPort,
      sidecarChanged: sidecarReservation.port !== portReservation.port + 1,
      inspectorChanged: inspectorReservation.port !== DEFAULT_WRANGLER_INSPECTOR_PORT,
      release: async () => {
        await Promise.allSettled(
          [...reservations].reverse().map((reservation) => reservation.release()),
        );
      },
    };
  } catch (error) {
    await Promise.allSettled(
      [...reservations].reverse().map((reservation) => reservation.release()),
    );
    throw error;
  }
}

function generateDevSecret(): string {
  return randomBytes(32).toString('hex');
}

function resolveWorkerVarBindings(sidecarPort?: number): string[] {
  const vars: string[] = [
    // `flarebase dev` owns the local Wrangler listener, which supplies the CF
    // client-IP compatibility header.
    'FLAREBASE_RUNTIME_MODE:local-development',
  ];

  if (sidecarPort) {
    vars.push(`FLAREBASE_DEV_SIDECAR_PORT:${sidecarPort}`);
  }

  const internalWorkerUrl = process.env.FLAREBASE_INTERNAL_WORKER_URL?.trim();
  if (internalWorkerUrl) {
    vars.push(`FLAREBASE_INTERNAL_WORKER_URL:${internalWorkerUrl.replace(/\/+$/, '')}`);
  }

  return vars;
}

function resolveWorkerCompileDefinitions(): string[] {
  return [LOCAL_DEV_BUILD_DEFINE];
}

function evaluateDevConfig(
  configPath: string,
  projectDir: string,
  envValues: Record<string, string>,
): Record<string, unknown> {
  const config = loadConfigSafe(configPath, projectDir, {
    env: envValues,
  });
  assertSingleD1ProjectConfig(config);
  validateAdminConfig(config as FlareBaseConfig);
  return config;
}

function missingDevJwtSecrets(env: Record<string, string>): string[] {
  return ['JWT_USER_SECRET', 'JWT_ADMIN_SECRET'].filter((key) => !env[key]?.trim());
}

export function ensureDevJwtSecrets(envFile?: string, shellEnv = process.env): string[] {
  const current = collectDevRuntimeConfigEnv(readExplicitEnvFile(envFile), shellEnv, !!envFile);
  const missing = missingDevJwtSecrets(current);
  if (missing.length === 0) return [];
  if (!envFile) {
    throw new Error(`Set ${missing.join(', ')} in the process environment or use --env-file with a private file.`);
  }
  upsertEnvFile(envFile, Object.fromEntries(missing.map((key) => [key, generateDevSecret()])), '# FlareBase runtime variables');
  return missing;
}

/**
 * `npm run flarebase -- dev` — Local development server using Miniflare.
 *
 * Wraps `wrangler dev` with:
 * 1. Plugin detection
 * 2. functions/ watch → _functions-registry.ts 자동 재생성
 * 3. flarebase.config.ts watch → runtime config refresh + wrangler 재시작
 */
export const devCommand = new Command('dev')
  .alias('dv')
  .description('Start local development server')
  .option('-p, --port <port>', 'Preferred port number', String(DEFAULT_DEV_PORT))
  .option('--auto-port', 'When the preferred --port is busy, use the next available port')
  .option('--host <host>', 'Bind wrangler dev to a specific host or IP address')
  .option('--inspector-port <port>', 'Bind wrangler dev inspector to a specific port')
  .option('--isolated [name]', 'Use an isolated local state directory (defaults to the selected port)')
  .option('--reset-local-db', 'Archive the selected local D1 store and exit without starting dev')
  .option('--open', 'Open admin dashboard in browser')
  .option('--no-frontend', 'Serve only the API and admin; use a separate business frontend dev server')
  .option('--env-file <path>', 'Read runtime variables from this explicit file')
  .action(async (options: {
    port: string;
    autoPort?: boolean;
    host?: string;
    inspectorPort?: string;
    open: boolean;
    frontend?: boolean;
    isolated?: DevIsolationOption;
    resetLocalDb?: boolean;
    envFile?: string;
  }, command: Command) => {
    const projectDir = resolve('.');
    const configPath = join(projectDir, 'flarebase.config.ts');
    const configDir = join(projectDir, 'config');
    const envFile = options.envFile === undefined ? undefined : resolve(options.envFile);
    const readRuntimeEnv = () => collectDevRuntimeConfigEnv(readExplicitEnvFile(envFile), process.env, !!envFile);
    const readReadyRuntimeEnv = () => {
      const values = readRuntimeEnv();
      const missing = missingDevJwtSecrets(values);
      if (missing.length > 0) throw new Error(`Missing runtime values: ${missing.join(', ')}.`);
      return values;
    };
    const devBundleOutput = join('.flarebase', 'targets', 'dev-app-primary');
    let devBundleDir = resolve(projectDir, devBundleOutput);

    if (!existsSync(configPath)) {
      raiseCliError({
        code: 'dev_config_not_found',
        message: 'flarebase.config.ts not found.',
        hint: 'Install FlareBase from Git and run `npm run flarebase -- init --no-dev`.',
      });
    }

    let generatedDevSecrets: string[] = [];
    try {
      // Refuse a retired layout before touching local secrets, state, or a dev bundle.
      evaluateDevConfig(configPath, projectDir, readRuntimeEnv());
      if (!options.resetLocalDb) generatedDevSecrets = ensureDevJwtSecrets(envFile);
    } catch (error) {
      raiseCliError({
        code: 'dev_runtime_config_failed',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Check flarebase.config.ts and the selected runtime variable source before starting dev.',
      });
    }

    const preferredPort = parsePort(options.port, '--port');
    const preferredInspectorPort = options.inspectorPort
      ? parsePort(options.inspectorPort, '--inspector-port')
      : undefined;
    const explicitPortRequested = command.getOptionValueSource('port') === 'cli';
    if (options.resetLocalDb && options.autoPort) {
      raiseCliError({
        code: 'dev_reset_target_ambiguous',
        message: '--reset-local-db cannot be combined with --auto-port.',
        hint: 'Use the exact --port and --isolated name associated with the local database.',
      });
    }
    const strictPort = options.resetLocalDb || (explicitPortRequested && !options.autoPort);
    let resolvedPorts: ReservedDevPorts;
    try {
      resolvedPorts = await reserveDevPorts(preferredPort, preferredInspectorPort, {
        strictPort,
      });
    } catch (error) {
      raiseCliError({
        code: 'dev_port_unavailable',
        message: (error as Error).message,
        hint: strictPort
          ? 'Choose a different --port or rerun with --auto-port to allow fallback.'
          : 'Choose a different port, free the port, or retry once the other dev server stops.',
      });
    }
    if (options.resetLocalDb) {
      try {
        const persistence = resolveDevPersistence(projectDir, resolvedPorts.port, options.isolated);
        const recoveryPath = resetPrimaryD1State(projectDir, persistence.persistTo);
        if (isJson()) {
          console.log(JSON.stringify({
            status: 'success', reset: !!recoveryPath, stateDir: persistence.persistTo,
            recoveryPath: recoveryPath ?? null,
          }));
        } else if (!isQuiet()) {
          console.log(recoveryPath
            ? `Archived local D1 data at ${recoveryPath}. Start dev to initialize fresh data.`
            : 'The selected local state has no D1 data to reset.');
        }
      } catch (error) {
        raiseCliError({
          code: 'dev_reset_local_db_failed',
          message: error instanceof Error ? error.message : String(error),
          hint: 'Stop dev and select a verified local project state before retrying.',
        });
      } finally {
        await resolvedPorts.release();
      }
      return;
    }

    let persistence: DevPersistence;
    let releasePrimaryState: () => void;
    try {
      persistence = resolveDevPersistence(projectDir, resolvedPorts.port, options.isolated);
      claimPrimaryD1State(projectDir, persistence.persistTo);
      releasePrimaryState = acquirePrimaryD1StateLease(projectDir, persistence.persistTo);
    } catch (error) {
      await resolvedPorts.release();
      raiseCliError({
        code: 'dev_runtime_config_failed',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Choose a fresh --isolated directory or restore the project-owned state.',
      });
    }
    const localApiUrl = `http://localhost:${resolvedPorts.port}`;
    const localAdminUrl = `${localApiUrl}/admin`;

    console.log(chalk.blue('⚡ Starting FlareBase dev server...'));
    if (resolvedPorts.portChanged) {
      console.log(chalk.yellow('↪'), `Port ${preferredPort} is in use — using ${resolvedPorts.port} instead`);
    } else {
      console.log(chalk.dim(`  Port: ${resolvedPorts.port}`));
    }
    console.log(chalk.dim(`  API: ${localApiUrl}`));
    console.log(chalk.dim(`  Admin: ${localAdminUrl}`));
    if (resolvedPorts.sidecarChanged) {
      console.log(
        chalk.yellow('↪'),
        `Sidecar port ${resolvedPorts.port + 1} is in use — using ${resolvedPorts.sidecarPort} instead`,
      );
    }
    if (!options.inspectorPort) {
      if (resolvedPorts.inspectorChanged) {
        console.log(
          chalk.yellow('↪'),
          `Inspector port ${DEFAULT_WRANGLER_INSPECTOR_PORT} is in use — using ${resolvedPorts.inspectorPort} instead`,
        );
      } else {
        console.log(chalk.dim(`  Inspector: ${resolvedPorts.inspectorPort}`));
      }
    }
    if (generatedDevSecrets.length > 0 && envFile) {
      const label = generatedDevSecrets.length === 1 ? 'secret' : 'secrets';
      console.log(
        chalk.green('✓'),
        `Generated missing local JWT ${label} in ${(relative(projectDir, envFile) || envFile)}`,
      );
    }

    let preparedBundleConfig: Record<string, unknown> | null = null;
    let isBundleSyncing = false;

    // Display release mode
    try {
      const envValues = readReadyRuntimeEnv();
      const config = evaluateDevConfig(configPath, projectDir, envValues);
      console.log(chalk.dim(`  State: ${persistence.persistTo}`));
      claimPrimaryD1State(projectDir, persistence.persistTo);
      const recordTableStorage = planLocalTableStorage(projectDir, persistence.persistTo, resolveDatabaseTables(config));
      const initialBundle = syncAppBundle(projectDir, devBundleOutput, {
        configEvaluationEnv: envValues,
        includeFrontendAssets: options.frontend,
      });
      recordTableStorage();
      writeDevBundleVars(initialBundle.outputDir, envValues);
      devBundleDir = initialBundle.outputDir;
      preparedBundleConfig = config;
      if (config.release) {
        console.log(
          chalk.yellow('🔒'),
          'Release mode (release: true) — local dev enforces explicit access rules.',
        );
        console.log(
          chalk.dim(
            '  Add public.* and access.* rules to match production behavior and avoid unexpected access-denied errors.',
          ),
        );
      } else {
        console.log(
          chalk.green('🔓'),
          'Development mode (release: false) — missing access rules fall back to allow-by-default locally.',
        );
        console.log(
          chalk.dim(
            '  This is dev-only behavior. Add explicit public.* and access.* rules to preview production behavior and silence fallback warnings.',
          ),
        );
      }
      console.log(chalk.dim(`  Bundle: ${relative(projectDir, devBundleDir) || devBundleDir}`));

    } catch (err) {
      const message = (err as Error).message ?? String(err);
      console.error(chalk.red('✗'), 'Failed to parse flarebase.config.ts:');
      // Show detailed error info (file location, syntax details) when available
      for (const line of message.split('\n').slice(0, 8)) {
        if (line.trim()) console.error(chalk.dim(`  ${line.trim()}`));
      }
    }

    console.log();

    const functionsDir = join(projectDir, 'functions');
    const syncDevBundle = (): boolean => {
      if (isBundleSyncing) return false;
      isBundleSyncing = true;
      try {
        const envValues = readReadyRuntimeEnv();
        const config = evaluateDevConfig(configPath, projectDir, envValues);
        claimPrimaryD1State(projectDir, persistence.persistTo);
        const recordTableStorage = planLocalTableStorage(projectDir, persistence.persistTo, resolveDatabaseTables(config));
        const result = syncAppBundle(projectDir, devBundleDir, {
          configEvaluationEnv: envValues,
          includeFrontendAssets: options.frontend,
        });
        recordTableStorage();
        writeDevBundleVars(result.outputDir, envValues);
        devBundleDir = result.outputDir;
        preparedBundleConfig = config;
        return true;
      } catch (err) {
        console.error(
          chalk.red('✗'),
          'App bundle refresh failed:',
          (err as Error).message?.split('\n')[0] ?? 'Unknown app bundle error.',
        );
        console.log(chalk.dim(`  → Check ${configPath} and the frontend/functions inputs, then save again.`));
        return false;
      } finally {
        isBundleSyncing = false;
      }
    };
    const syncDevFunctions = (): boolean => {
      if (isBundleSyncing) return false;
      isBundleSyncing = true;
      try {
        const config = evaluateDevConfig(configPath, projectDir, readReadyRuntimeEnv());
        syncAppBundleFunctions(projectDir, devBundleDir, config.plugins as PluginInstance[] | undefined);
        return true;
      } catch (err) {
        console.error(
          chalk.red('✗'),
          'Function bundle refresh failed:',
          (err as Error).message?.split('\n')[0] ?? 'Unknown function bundle error.',
        );
        console.log(chalk.dim(`  → Check ${functionsDir}, then save again.`));
        return false;
      } finally {
        isBundleSyncing = false;
      }
    };
    let functionsDebounce: ReturnType<typeof setTimeout> | null = null;
    let configDebounce: ReturnType<typeof setTimeout> | null = null;
    let configPathDebounce: ReturnType<typeof setTimeout> | null = null;
    const configDirDebounces = new Map<string, ReturnType<typeof setTimeout>>();
    let envPathDebounce: ReturnType<typeof setTimeout> | null = null;
    let extensionsDebounce: ReturnType<typeof setTimeout> | null = null;
    let respawnTimer: ReturnType<typeof setTimeout> | null = null;
    let wranglerProcess: ChildProcess | null = null;
    let lastConfigSignature = getPathSignature(configPath);
    const configFileSignatures = new Map<string, string | null>();
    const cleanupHandles: Array<{ close: () => void }> = [];
    let tempWranglerPath: string | null = null;
    let sidecarServer: ReturnType<typeof import('node:http').createServer> | null = null;
    let keepRunning = true;
    let restartRequested = false;
    let interruptionSignal: NodeJS.Signals | null = null;
    let sessionSettled = false;

    // ─── Watch: functions/ → 자동 재생성 ───
    if (existsSync(functionsDir)) {
      try {
        const watcher = watch(functionsDir, { recursive: true }, (_eventType, filename) => {
          if (!filename || !filename.endsWith('.ts')) return;
          if (filename.split(/[\\/]/).some((part) => part.startsWith('.')) || filename.endsWith('.tmp')) return;

          // Debounce: 파일 저장 시 여러 이벤트 발생 → 300ms 후 1번만 실행
          if (functionsDebounce) clearTimeout(functionsDebounce);
          functionsDebounce = setTimeout(() => {
            functionsDebounce = null;
            if (!keepRunning || sessionSettled) return;
            console.log();
            console.log(chalk.blue('🔄'), `functions/${filename} changed — refreshing app bundle...`);
            if (syncDevFunctions()) {
              console.log(chalk.green('✓'), 'Dev app bundle refreshed');
            }
          }, 300);
        });
        cleanupHandles.push(watcher);
        console.log(chalk.dim('  👀 Watching functions/ for changes'));
      } catch {
        // watch may not support recursive on all platforms
      }
    }

    // ─── Watch: flarebase.config.ts → runtime reload ───
    function cleanupTempWrangler(): void {
      if (!tempWranglerPath) return;
      try {
        unlinkSync(tempWranglerPath);
      } catch {
        /* cleanup non-fatal */
      }
      tempWranglerPath = null;
    }

    async function releaseSessionResources(): Promise<void> {
      if (functionsDebounce) {
        clearTimeout(functionsDebounce);
        functionsDebounce = null;
      }
      if (configDebounce) {
        clearTimeout(configDebounce);
        configDebounce = null;
      }
      if (configPathDebounce) {
        clearTimeout(configPathDebounce);
        configPathDebounce = null;
      }
      for (const timer of configDirDebounces.values()) {
        clearTimeout(timer);
      }
      configDirDebounces.clear();
      if (envPathDebounce) {
        clearTimeout(envPathDebounce);
        envPathDebounce = null;
      }
      if (extensionsDebounce) {
        clearTimeout(extensionsDebounce);
        extensionsDebounce = null;
      }
      if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = null;
      }
      const activeWrangler = wranglerProcess;
      wranglerProcess = null;
      if (activeWrangler) {
        await terminateChildProcessTree(activeWrangler, keepRunning ? 'SIGTERM' : 'SIGKILL');
      }
      cleanupTempWrangler();
      for (const handle of cleanupHandles.splice(0)) {
        try {
          handle.close();
        } catch {
          /* ignore watcher close errors */
        }
      }
      const activeSidecar = sidecarServer;
      sidecarServer = null;
      await closeHttpServer(activeSidecar);
      releasePrimaryState();
      await resolvedPorts.release();
    }

    let resolveSession!: () => void;
    let rejectSession!: (error: unknown) => void;
    const sessionDone = new Promise<void>((resolve, reject) => {
      resolveSession = resolve;
      rejectSession = reject;
    });

    async function settleSession(error?: unknown): Promise<void> {
      if (sessionSettled) return;
      sessionSettled = true;
      await releaseSessionResources();
      if (error) {
        rejectSession(error);
      } else {
        resolveSession();
      }
    }

    const onConfigChange = (label: string) => {
      if (!keepRunning || sessionSettled) return;
      if (functionsDebounce) {
        clearTimeout(functionsDebounce);
        functionsDebounce = null;
      }
      if (configDebounce) clearTimeout(configDebounce);
      configDebounce = setTimeout(() => {
        configDebounce = null;
        if (!keepRunning || sessionSettled) return;
        console.log();
        console.log(chalk.blue('🔄'), `${label} changed — reloading config...`);
        if (!syncDevBundle()) {
          return;
        }
        if (wranglerProcess) {
          console.log(chalk.yellow('♻️'), 'Restarting wrangler dev...');
          restartRequested = true;
          void terminateChildProcessTree(wranglerProcess, 'SIGTERM');
        }
      }, 500);
    };

    try {
      // Editors atomically replace the config inode; watch the parent so
      // later edits continue to be observed after the first replacement.
      const watcher = watch(dirname(configPath), (_eventType, filename) => {
        if (filename && filename !== basename(configPath)) return;
        if (configPathDebounce) clearTimeout(configPathDebounce);
        configPathDebounce = setTimeout(() => {
          configPathDebounce = null;
          if (!keepRunning || sessionSettled) return;
          const nextSignature = getPathSignature(configPath);
          if (!nextSignature || nextSignature === lastConfigSignature) return;
          lastConfigSignature = nextSignature;
          onConfigChange('flarebase.config.ts');
        }, 150);
      });
      cleanupHandles.push(watcher);
      console.log(chalk.dim('  👀 Watching flarebase.config.ts for changes'));
    } catch {
      // file watch error — non-fatal
    }

    if (existsSync(configDir)) {
      for (const filePath of listConfigWatchFiles(configDir)) {
        configFileSignatures.set(filePath, getPathSignature(filePath));
      }
      try {
        const watcher = watch(configDir, { recursive: true }, (_eventType, filename) => {
          if (!filename || !/\.(ts|js|mts|cts|mjs|cjs)$/.test(filename)) return;
          const changedPath = join(configDir, filename);
          const existingDebounce = configDirDebounces.get(changedPath);
          if (existingDebounce) clearTimeout(existingDebounce);
          configDirDebounces.set(
            changedPath,
            setTimeout(() => {
              configDirDebounces.delete(changedPath);
              if (!keepRunning || sessionSettled) return;
              const nextSignature = getPathSignature(changedPath);
              const previousSignature = configFileSignatures.get(changedPath) ?? null;
              if (nextSignature === previousSignature) return;
              if (!nextSignature && previousSignature === null) return;
              configFileSignatures.set(changedPath, nextSignature);
              onConfigChange(`config/${filename}`);
            }, 150),
          );
        });
        cleanupHandles.push(watcher);
        console.log(chalk.dim('  👀 Watching config/ for changes'));
      } catch {
        // file watch error — non-fatal
      }
    }

    const adminExtensionsDir = (preparedBundleConfig?.admin as { extensions?: { directory?: string } } | undefined)?.extensions?.directory;
    if (typeof adminExtensionsDir === 'string' && adminExtensionsDir.trim()) {
      const resolvedExtensionsDir = resolve(projectDir, adminExtensionsDir);
      if (existsSync(resolvedExtensionsDir)) {
        try {
          const watcher = watch(resolvedExtensionsDir, { recursive: true }, (_eventType, filename) => {
            if (filename && filename.split(/[\\/]/).some((part) => part.startsWith('.'))) return;
            if (extensionsDebounce) clearTimeout(extensionsDebounce);
            extensionsDebounce = setTimeout(() => {
              extensionsDebounce = null;
              if (!keepRunning || sessionSettled) return;
              onConfigChange(`admin extensions (${adminExtensionsDir})`);
            }, 250);
          });
          cleanupHandles.push(watcher);
          console.log(chalk.dim(`  👀 Watching ${adminExtensionsDir} for admin extension changes`));
        } catch {
          // watch may not support recursive on all platforms
        }
      }
    }

    if (envFile) {
      let lastEnvSignature = getPathSignature(envFile);
      try {
        const watcher = watch(dirname(envFile), (_event, filename) => {
          if (filename && filename !== basename(envFile)) return;
          if (envPathDebounce) clearTimeout(envPathDebounce);
          envPathDebounce = setTimeout(() => {
            envPathDebounce = null;
            if (!keepRunning || sessionSettled) return;
            const nextSignature = getPathSignature(envFile);
            if (nextSignature === lastEnvSignature) return;
            lastEnvSignature = nextSignature;
            onConfigChange(basename(envFile));
          }, 150);
        });
        cleanupHandles.push(watcher);
        console.log(chalk.dim(`  👀 Watching ${relative(projectDir, envFile) || envFile} for changes`));
      } catch (error) {
        console.warn('Could not watch --env-file:', (error as Error).message);
      }
    }

    console.log();

    // ─── Start Schema Editor Sidecar ───
    const sidecarPort = resolvedPorts.sidecarPort;

    try {
      const { startSidecar } = await import('../lib/dev-sidecar.js');
      const devVars = readReadyRuntimeEnv();
      const adminSecret = devVars.JWT_ADMIN_SECRET;

      if (adminSecret) {
        sidecarServer = startSidecar({
          port: sidecarPort,
          workerPort: resolvedPorts.port,
          configPath,
          projectDir,
          adminSecret,
          envFile,
          readRuntimeEnv,
        });
      } else {
        console.log(
          chalk.dim(
            '  📐 Schema Editor sidecar skipped — API server will continue to run. Provide JWT_ADMIN_SECRET to enable the local schema editor.',
          ),
        );
      }
    } catch (err) {
      console.log(
        chalk.dim('  📐 Schema Editor sidecar skipped — API server will continue to run:'),
        (err as Error).message,
      );
    }

    // ─── Start wrangler dev (with auto-restart) ───
    function refreshTempWrangler(): void {
      cleanupTempWrangler();

      let config: Record<string, unknown> | undefined;
      if (preparedBundleConfig) {
        config = preparedBundleConfig;
        preparedBundleConfig = null;
      } else {
        try {
          const envValues = readReadyRuntimeEnv();
          config = evaluateDevConfig(configPath, projectDir, envValues);
          claimPrimaryD1State(projectDir, persistence.persistTo);
          const recordTableStorage = planLocalTableStorage(projectDir, persistence.persistTo, resolveDatabaseTables(config));
          const bundle = syncAppBundle(projectDir, devBundleDir, {
            configEvaluationEnv: envValues,
            includeFrontendAssets: options.frontend,
          });
          recordTableStorage();
          writeDevBundleVars(bundle.outputDir, envValues);
          devBundleDir = bundle.outputDir;
        } catch (err) {
          const detail = (err as Error).message ?? String(err);
          const firstLine = detail.split('\n')[0];
          throw new Error(
            `Failed to evaluate flarebase.config.ts for dev runtime:\n  ${firstLine}` +
            (detail.includes('\n') ? '\n  ' + detail.split('\n').slice(1, 5).map(l => l.trim()).filter(Boolean).join('\n  ') : ''),
            { cause: err },
          );
        }
      }

      tempWranglerPath = generateTempWranglerToml(
        join(devBundleDir, 'wrangler.toml'),
        {
          bindings: resolveLocalDevBindings(config),
          requirePrimaryD1: true,
          triggerMode: 'preserve',
          rateLimitBindings: resolveDevRateLimitBindings(),
          requiredCompatibilityFlags: DEV_REQUIRED_COMPATIBILITY_FLAGS,
        },
      );
    }

    function startWrangler() {
      if (!keepRunning || sessionSettled) return;
      const recentWranglerStderr: string[] = [];
      let wranglerStderrDisplayRemainder = '';
      let wranglerStderrCaptureRemainder = '';

      try {
        refreshTempWrangler();
      } catch (err) {
        void settleSession(Object.assign(new Error((err as Error).message), {
          flarebaseCode: 'dev_runtime_config_failed',
        }));
        return;
      }
      const wranglerTool = prepareWranglerDevTool(projectDir, undefined, sidecarServer ? sidecarPort : undefined);

      const wranglerArgs = [...wranglerTool.argsPrefix, 'dev', '--port', String(resolvedPorts.port)];
      if (options.host) {
        wranglerArgs.push('--ip', options.host);
      }
      if (options.inspectorPort) {
        wranglerArgs.push('--inspector-port', String(resolvedPorts.inspectorPort));
      } else {
        wranglerArgs.push('--inspector-port', String(resolvedPorts.inspectorPort));
      }

      // Pass internal-only runtime vars to the worker.
      for (const definition of resolveWorkerCompileDefinitions()) {
        wranglerArgs.push('--define', definition);
      }
      for (const binding of resolveWorkerVarBindings(sidecarServer ? sidecarPort : undefined)) {
        wranglerArgs.push('--var', binding);
      }

      wranglerArgs.push('--persist-to', persistence.persistTo);

      if (tempWranglerPath) {
        wranglerArgs.push('--config', tempWranglerPath);
      }

      wranglerProcess = spawn(wranglerTool.command, wranglerArgs, {
        cwd: devBundleDir,
        stdio: ['inherit', 'inherit', 'pipe'],
        detached: process.platform !== 'win32',
        env: resolveWranglerDevProcessEnv(process.env),
      });

      wranglerProcess.stderr?.setEncoding('utf8');
      wranglerProcess.stderr?.on('data', (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const filtered = filterWranglerStderrChunkForDisplay(text, wranglerStderrDisplayRemainder);
        wranglerStderrDisplayRemainder = filtered.remainder;
        if (!filtered.display) return;

        process.stderr.write(filtered.display);
        wranglerStderrCaptureRemainder = appendRecentOutputChunk(
          recentWranglerStderr,
          filtered.display,
          wranglerStderrCaptureRemainder,
        );
      });

      // Wrap wrangler process errors with FlareBase-specific guidance so users
      // don't have to decipher raw wrangler/Miniflare output on their own.
      wranglerProcess.on('error', (err) => {
        void settleSession(Object.assign(new Error(err.message), {
          flarebaseCode: 'wrangler_dev_start_failed',
        }));
      });

      wranglerProcess.on('exit', (code) => {
        const shouldRespawn = restartRequested;
        restartRequested = false;
        const finalDisplay = flushWranglerStderrDisplayRemainder(wranglerStderrDisplayRemainder);
        wranglerStderrDisplayRemainder = '';
        if (finalDisplay) {
          process.stderr.write(finalDisplay);
          wranglerStderrCaptureRemainder = appendRecentOutputChunk(
            recentWranglerStderr,
            finalDisplay,
            wranglerStderrCaptureRemainder,
          );
        }
        flushRecentOutputRemainder(recentWranglerStderr, wranglerStderrCaptureRemainder);
        wranglerStderrCaptureRemainder = '';
        cleanupTempWrangler();
        if (shouldRespawn && keepRunning && !sessionSettled) {
          // Config change triggered restart → respawn wrangler
          if (respawnTimer) clearTimeout(respawnTimer);
          respawnTimer = setTimeout(() => {
            respawnTimer = null;
            if (!keepRunning || sessionSettled) return;
            startWrangler();
          }, 500);
        } else {
          if (keepRunning) {
            if (code && code !== 0) {
              void settleSession(Object.assign(new Error(`Wrangler exited with code ${code}.`), {
                flarebaseCode: 'wrangler_dev_exit',
                exitCode: code,
                diagnostics: [...recentWranglerStderr],
              }));
              return;
            }
            void settleSession();
          } else {
            void settleSession(
              interruptionSignal
                ? new CommanderError(130, interruptionSignal, '')
                : undefined,
            );
          }
        }
      });


    }

    startWrangler();

    // Auto-open admin dashboard when server is ready
    if (options.open) {
      waitForServer(resolvedPorts.port).then((ready) => {
        if (ready) {
          const url = localAdminUrl;
          console.log(chalk.green('✓'), `Opening ${chalk.cyan(url)}`);
          openBrowser(url);
        }
      });
    }

    // Forward signals → clean shutdown
    const handleSigint = () => {
      keepRunning = false;
      interruptionSignal = 'SIGINT';
      restartRequested = false;
      if (wranglerProcess) {
        void terminateChildProcessTree(wranglerProcess, 'SIGINT');
      } else {
        void settleSession(new CommanderError(130, 'SIGINT', ''));
      }
    };
    const handleSigterm = () => {
      keepRunning = false;
      interruptionSignal = 'SIGTERM';
      restartRequested = false;
      if (wranglerProcess) {
        void terminateChildProcessTree(wranglerProcess, 'SIGTERM');
      } else {
        void settleSession(new CommanderError(130, 'SIGTERM', ''));
      }
    };
    process.on('SIGINT', handleSigint);
    process.on('SIGTERM', handleSigterm);

    try {
      await sessionDone;
    } catch (error) {
      process.off('SIGINT', handleSigint);
      process.off('SIGTERM', handleSigterm);
      if (error instanceof CommanderError || isCliStructuredError(error)) throw error;

      const devError = error as Error & { flarebaseCode?: string; exitCode?: number; diagnostics?: string[] };
      if (devError.flarebaseCode === 'dev_runtime_config_failed') {
        raiseCliError({
          code: 'dev_runtime_config_failed',
          message: devError.message,
          hint: 'Check flarebase.config.ts and the generated wrangler runtime config, then retry.',
        });
      }
      if (devError.flarebaseCode === 'wrangler_dev_start_failed') {
        raiseCliError({
          code: 'wrangler_dev_start_failed',
          message: `Failed to start wrangler dev: ${devError.message}`,
          hint: devError.message.includes('ENOENT')
            ? 'Wrangler binary not found. Run `npm install` and ensure wrangler is installed.'
            : 'Check your wrangler.toml and flarebase.config.ts, then retry `npm run flarebase -- dev`.',
        });
      }
      if (devError.flarebaseCode === 'wrangler_dev_exit') {
        raiseCliError({
          code: 'wrangler_dev_exit',
          message: devError.message,
          hint: inferWranglerDevExitHint(devError.diagnostics ?? []),
          details: devError.diagnostics?.length ? devError.diagnostics : undefined,
        }, devError.exitCode ?? 1);
      }
      throw error;
    }

    process.off('SIGINT', handleSigint);
    process.off('SIGTERM', handleSigterm);
  });

// ─── Helper: Functions Registry Rebuild ───

function rebuildFunctionsRegistry(functionsDir: string, registryPath: string): void {
  try {
    const functions = existsSync(functionsDir) ? scanFunctions(functionsDir) : [];
    // Plugin functions are registered at runtime from config.plugins[] (Explicit Import Pattern).
    validateRouteNames(functions);
    generateFunctionRegistry(functions, registryPath, {
      configImportPath: './generated-config.js',
      functionsImportBasePath: relative(dirname(registryPath), functionsDir).replace(/\\/g, '/'),
    });

    if (functions.length > 0) {
      console.log(
        chalk.green('✓'),
        `Registry rebuilt: ${functions.length} function(s) →`,
        functions.map((f) => chalk.cyan(f.name)).join(', '),
      );
    } else {
      console.log(
        chalk.green('✓'),
        'Registry rebuilt: 0 user function(s) — plugin functions remain available',
      );
    }
  } catch (err) {
    console.error(chalk.red('✗'), 'Failed to rebuild functions registry:', (err as Error).message);
  }
}

function getPathSignature(path: string): string | null {
  try {
    const content = readFileSync(path);
    return createHash('sha1').update(content).digest('hex');
  } catch {
    return null;
  }
}

function listConfigWatchFiles(configDir: string): string[] {
  const files: string[] = [];
  const queue = [configDir];

  while (queue.length > 0) {
    const currentDir = queue.pop();
    if (!currentDir) continue;

    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (/\.(ts|js|mts|cts|mjs|cjs)$/.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

export const _devInternals = {
  rebuildFunctionsRegistry,
  getPathSignature,
  listConfigWatchFiles,
  parsePort,
  getPortReservationPath,
  findAndReservePort,
  findAvailablePort,
  isPortAvailable,
  resolveDevPorts,
  reserveDevPorts,
  resolveDevPersistence,
  resolveWorkerVarBindings,
  resolveWorkerCompileDefinitions,
  assertNoLocalDevBuildMarker,
  sanitizeIsolationName,
  ensureDevJwtSecrets,
  collectDevRuntimeConfigEnv,
  serializeDevBundleVars,
  writeDevBundleVars,
  resolveWranglerDevProcessEnv,
  requiredDevCompatibilityFlags: DEV_REQUIRED_COMPATIBILITY_FLAGS,
  evaluateDevConfig,
  resolveDevRateLimitBindings,
  appendRecentOutputChunk,
  inferWranglerDevExitHint,
  shouldSuppressWranglerStderrLine,
  filterWranglerStderrChunkForDisplay,
};

// ─── Helper: Auto-open browser ───

/** Poll the dev server health endpoint until it responds. */
async function waitForServer(port: number, maxRetries = 30): Promise<boolean> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(`http://localhost:${port}/api/health`);
      if (res.ok) return true;
    } catch {
      // Server not ready yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** Open a URL in the default browser (cross-platform). */
function openBrowser(url: string): void {
  if (process.platform === 'darwin') {
    spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
  } else if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', url], { stdio: 'ignore', detached: true }).unref();
  } else {
    spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
  }
}
