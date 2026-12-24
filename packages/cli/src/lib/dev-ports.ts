import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import {
  unlinkSync,
  promises as fsPromises,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const DEFAULT_DEV_PORT = 8787;
export const DEFAULT_WRANGLER_INSPECTOR_PORT = 9231;
const PORT_SEARCH_LIMIT = 50;
const PORT_RESERVATION_STALE_GRACE_MS = 10_000;
const WRANGLER_EXIT_GRACE_MS = 2_500;
const WRANGLER_FORCE_KILL_GRACE_MS = 1_000;
const PORT_RESERVATION_DIR = process.env.FLAREBASE_DEV_PORT_RESERVATION_DIR
  ? resolve(process.env.FLAREBASE_DEV_PORT_RESERVATION_DIR)
  : join(tmpdir(), `flarebase-dev-port-reservations-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);

const activePortReservations = new Set<string>();
let portReservationCleanupRegistered = false;

export type DevIsolationOption = string | boolean | undefined;

export interface ResolvedDevPorts {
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

export interface ReservedDevPorts extends ResolvedDevPorts {
  release: () => Promise<void>;
}

export interface DevPersistence {
  persistTo: string;
  label: string;
}

export interface ReserveDevPortOptions {
  strictPort?: boolean;
}


export function parsePort(value: string, flagName: string): number {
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

export async function terminateChildProcessTree(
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

export async function closeHttpServer(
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

export function getPortReservationPath(port: number): string {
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

export function sanitizeIsolationName(value: string): string {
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


// ─── Helper: Auto-open browser ───

/** Poll the dev server health endpoint until it responds. */
export async function waitForServer(port: number, maxRetries = 30): Promise<boolean> {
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
export function openBrowser(url: string): void {
  if (process.platform === 'darwin') {
    spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
  } else if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', url], { stdio: 'ignore', detached: true }).unref();
  } else {
    spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
  }
}

