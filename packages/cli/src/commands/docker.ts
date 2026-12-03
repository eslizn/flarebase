import { Command } from 'commander';
import { spawn, execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import chalk from 'chalk';
import { raiseCliError, raiseNeedsInput } from '../lib/agent-contract.js';
import { isJson, isNonInteractive, isQuiet } from '../lib/cli-context.js';
import { parseEnvFile } from '../lib/dev-sidecar.js';
import {
  ensureBootstrapAdmin,
  normalizeAdminEmail,
  promptValue,
  validateAdminEmail,
  type EnsureBootstrapAdminResult,
} from '../lib/admin-bootstrap.js';
import { createAppBundle, type CreateAppBundleResult } from '../lib/app-bundle.js';
import {
  createDockerContextGenerationManager,
  type DockerContextGenerationManager,
  type DockerContextLease,
} from '../lib/docker-context-generation.js';
import {
  generateTempWranglerToml,
  RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS,
} from '../lib/deploy-shared.js';
import { loadConfigSafe } from '../lib/load-config.js';
import { resolveLocalDevBindings } from '../lib/project-runtime.js';
import { assertArtifactSymlinksContained } from '../lib/pack.js';

const FLAREBASE_CONFIG_FILES = ['flarebase.config.ts', 'flarebase.config.js'];
const SELF_HOSTING_GUIDE_URL = 'https://github.com/eslizn/flarebase/blob/master/docs/docs/getting-started/self-hosting.md';
const RELEASE_ENV_HEADER = '# FlareBase Production Environment Variables';
const DOCKER_RUNTIME_HEALTH_TIMEOUT_MS = 90_000;
const DOCKER_RUNTIME_HEALTH_PROBE_TIMEOUT_MS = 20_000;
const PROTECTED_ENTRYPOINT_PATH = '/usr/local/bin/flarebase-entrypoint.sh';
const PROTECTED_ENTRYPOINT_MODULE = '/app/.flarebase/self-host/self-host-docker-entrypoint.mjs';
const DOCKER_DEPLOYMENT_ID = 'FLAREBASE_DOCKER_DEPLOYMENT_ID';
const DOCKER_DEPLOYMENT_ID_PATTERN = /^[a-f0-9]{32}$/;
interface DockerProcessResult {
  stdout: string;
  stderr: string;
}

function extractCommandFailure(error: unknown): { message: string; stdout?: string; stderr?: string } {
  if (!(error instanceof Error)) {
    return { message: 'Command failed for an unknown reason.' };
  }

  const execError = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
  const stderr = typeof execError.stderr === 'string'
    ? execError.stderr.trim()
    : Buffer.isBuffer(execError.stderr)
      ? execError.stderr.toString('utf-8').trim()
      : undefined;
  const stdout = typeof execError.stdout === 'string'
    ? execError.stdout.trim()
    : Buffer.isBuffer(execError.stdout)
      ? execError.stdout.toString('utf-8').trim()
      : undefined;

  return {
    message: stderr || stdout || error.message,
    ...(stdout ? { stdout } : {}),
    ...(stderr ? { stderr } : {}),
  };
}

function dockerContainerExists(name: string): boolean {
  try {
    // `docker container inspect` matches by exact name or id and exits
    // non-zero when the container does not exist.
    execFileSync('docker', ['container', 'inspect', name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function readContainerStorage(name: string): { id: string; volume?: string } {
  const raw = execFileSync('docker', ['container', 'inspect', name, '--format', '{{.Id}} {{json .Mounts}}'], {
    encoding: 'utf-8', stdio: 'pipe', timeout: 10_000,
  });
  const [id, mountsJson] = raw.trim().split(/ (.+)/s);
  if (!id || !mountsJson || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Unable to identify the existing Docker container.');
  const mounts = JSON.parse(mountsJson) as Array<{ Type: string; Destination: string; Name?: string }>;
  const volume = mounts.find((mount) => mount.Type === 'volume' && mount.Destination === '/data')?.Name;
  return { id, volume };
}

async function runDockerProcess(
  args: string[],
  options: {
    cwd?: string;
    inheritOutput?: boolean;
    spawnProcess?: typeof spawn;
    signalTarget?: Pick<NodeJS.Process, 'on' | 'off'>;
  },
): Promise<DockerProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const spawnProcess = options.spawnProcess ?? spawn;
    const signalTarget = options.signalTarget ?? process;
    const child = spawnProcess('docker', args, {
      cwd: options.cwd,
      stdio: options.inheritOutput ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let spawnError: Error | null = null;
    let settled = false;

    if (!options.inheritOutput) {
      child.stdout?.on('data', (chunk: string | Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk: string | Buffer) => {
        stderr += chunk.toString();
      });
    }

    const signalForwarders: Array<[NodeJS.Signals, () => void]> = [];
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const forward = () => {
        child.kill(signal);
      };
      signalForwarders.push([signal, forward]);
      signalTarget.on(signal, forward);
    }

    const cleanup = () => {
      for (const [signal, forward] of signalForwarders) {
        signalTarget.off(signal, forward);
      }
    };

    child.once('error', (error) => {
      spawnError = error;
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (spawnError) {
        Object.assign(spawnError, { stdout, stderr, exitCode: code, signal });
        reject(spawnError);
        return;
      }
      if (code === 0 && signal === null) {
        resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() });
        return;
      }

      const fallback = signal
        ? `docker ${args[0]} terminated by ${signal}.`
        : `docker ${args[0]} failed with exit code ${code ?? 'unknown'}.`;
      const error = new Error(stderr.trim() || stdout.trim() || fallback);
      Object.assign(error, { stdout, stderr, code, signal });
      reject(error);
    });
  });
}

function ensureDockerAvailable(): void {
  try {
    execFileSync('docker', ['--version'], { stdio: 'ignore', timeout: 5_000 });
  } catch {
    raiseCliError({
      code: 'docker_unavailable',
      message: 'Docker is not installed or not running.',
      hint: 'Install Docker Desktop or start the Docker daemon before retrying.',
      details: {
        installUrl: 'https://docs.docker.com/get-docker/',
      },
    });
  }

  if (!isDockerDaemonResponsive()) {
    raiseCliError({
      code: 'docker_daemon_unavailable',
      message: 'Docker is installed, but the Docker daemon is not responding.',
      hint: 'Start Docker Desktop and wait for the engine to become ready before retrying.',
    });
  }
}

function isDockerDaemonResponsive(
  runner: typeof execFileSync = execFileSync,
): boolean {
  try {
    runner('docker', ['info', '--format', '{{json .ServerVersion}}'], {
      stdio: 'ignore',
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

function assertImageExists(tag: string): void {
  try {
    execFileSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' });
  } catch {
    raiseCliError({
      code: 'docker_image_not_found',
      message: `Docker image '${tag}' not found.`,
      hint: 'Run `npm run flarebase -- docker build` first.',
      details: { tag },
    });
  }
}

interface DockerExecutionConfig {
  Entrypoint?: unknown;
  Cmd?: unknown;
}

function normalizeExecVector(value: unknown, context: string): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${context} must use JSON exec form.`);
  }
  return value as string[];
}

function resolveProtectedEntrypoint(config: DockerExecutionConfig): string[] | null {
  const entrypoint = normalizeExecVector(config.Entrypoint, 'Docker ENTRYPOINT');
  const command = normalizeExecVector(config.Cmd, 'Docker CMD');
  const vector = entrypoint && entrypoint.length > 0 ? entrypoint : command;
  if (vector && (
    (vector.length === 1 && vector[0] === PROTECTED_ENTRYPOINT_PATH)
    || (vector.length === 2 && vector[0] === 'node' && vector[1] === PROTECTED_ENTRYPOINT_MODULE)
  )) return vector;
  return null;
}

function consumesProtectedEntrypoint(config: DockerExecutionConfig): boolean {
  return resolveProtectedEntrypoint(config) !== null;
}

function dockerfileLogicalLines(source: string): string[] {
  const lines: string[] = [];
  let pending = '';
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!pending && (!trimmed || trimmed.startsWith('#'))) continue;
    const continued = /\\\s*$/.test(trimmed);
    const part = trimmed.replace(/\\\s*$/, '').trim();
    pending = pending ? `${pending} ${part}` : part;
    if (!continued) {
      if (pending) lines.push(pending);
      pending = '';
    }
  }
  if (pending) throw new Error('Dockerfile ends with an unterminated continuation.');
  return lines;
}

function readDockerfileExecInstruction(
  value: string,
  context: 'ENTRYPOINT' | 'CMD',
): string[] {
  if (!value.startsWith('[')) {
    throw new Error(`Final-stage ${context} must use JSON exec form.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`Final-stage ${context} is not valid JSON exec form.`, { cause: error });
  }
  return normalizeExecVector(parsed, `Final-stage ${context}`) ?? [];
}

function assertProtectedDockerfile(source: string): void {
  const lines = dockerfileLogicalLines(source);
  let sawFrom = false;
  let entrypoint: string[] | null = null;
  let command: string[] | null = null;
  for (const line of lines) {
    const instruction = /^([A-Za-z]+)\s+([\s\S]+)$/.exec(line);
    if (!instruction) continue;
    const name = instruction[1]?.toUpperCase();
    const value = instruction[2]?.trim() ?? '';
    if (name === 'FROM') {
      sawFrom = true;
      entrypoint = null;
      command = null;
      continue;
    }
    if (!sawFrom) continue;
    if (name === 'ENTRYPOINT') entrypoint = readDockerfileExecInstruction(value, 'ENTRYPOINT');
    if (name === 'CMD') command = readDockerfileExecInstruction(value, 'CMD');
  }
  if (!sawFrom) throw new Error('Dockerfile has no build stage.');
  if (!/\.flarebase\/targets\/docker-app(?:\/|\s)/.test(source)) {
    throw new Error('Dockerfile must consume the generated .flarebase/targets/docker-app bundle.');
  }
  if (!consumesProtectedEntrypoint({ Entrypoint: entrypoint, Cmd: command })) {
    throw new Error(
      `Final image execution must consume ${PROTECTED_ENTRYPOINT_PATH} `
        + `or node ${PROTECTED_ENTRYPOINT_MODULE} in JSON exec form.`,
    );
  }
}

function dockerDataMount(volume?: string, readOnly = false): string {
  if (volume !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(volume)) {
    throw new Error('--volume must be a Docker named volume (not a bind path or mount options).');
  }
  return `type=volume,${volume === undefined ? '' : `source=${volume},`}target=/data,volume-nocopy${readOnly ? ',readonly' : ''}`;
}

interface ProtectedDockerImage {
  id: string;
  executable: string;
  args: string[];
}

function verifyDockerVolume(
  image: ProtectedDockerImage,
  deploymentId: string,
  volume?: string,
  runner: typeof execFileSync = execFileSync,
): 'empty' | 'owned' {
  const output = runner('docker', [
    'run', '--rm', '--network', 'none', '--read-only',
    '--mount', dockerDataMount(volume, true),
    '--env', 'PERSIST_DIR=/data',
    '--env', `${DOCKER_DEPLOYMENT_ID}=${deploymentId}`,
    '--entrypoint', image.executable, image.id, ...image.args, '--verify-persistence',
  ], { encoding: 'utf-8', stdio: 'pipe', timeout: 30_000 }).toString().trim();
  if (output === 'flarebase-docker-volume-v1:empty') return 'empty';
  if (output === 'flarebase-docker-volume-v1:owned') return 'owned';
  throw new Error('Docker image did not report a valid FlareBase volume check result.');
}

function assertProtectedDockerImage(
  tag: string,
  runner: typeof execFileSync = execFileSync,
): ProtectedDockerImage {
  const raw = runner(
    'docker',
    ['image', 'inspect', tag, '--format', '{{json .}}'],
    { encoding: 'utf-8', stdio: 'pipe' },
  );
  const { Id, Config } = JSON.parse(String(raw)) as { Id: string; Config: DockerExecutionConfig };
  const entrypoint = resolveProtectedEntrypoint(Config);
  if (!entrypoint || !/^sha256:[a-f0-9]{64}$/.test(Id)) {
    throw new Error(`Docker image '${tag}' does not consume the protected self-host entrypoint.`);
  }
  const image = { id: Id, executable: entrypoint[0]!, args: entrypoint.slice(1) };
  if (verifyDockerVolume(image, randomBytes(16).toString('hex'), undefined, runner) !== 'empty') {
    throw new Error('Docker image verification requires an empty anonymous volume.');
  }
  return image;
}

function hasFlareBaseConfig(dir: string): boolean {
  return FLAREBASE_CONFIG_FILES.some((name) => existsSync(resolve(dir, name)));
}

function hasFlareBaseCliScript(script: string): boolean {
  return /(^|\s)(npx\s+)?flarebase\b/.test(script) || script.includes('packages/cli/dist/index.js');
}

function hasFlareBasePackageMarker(dir: string): boolean {
  const packageJsonPath = resolve(dir, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return false;
  }

  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as {
      scripts?: Record<string, unknown>;
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const scripts = pkg.scripts ?? {};
    const dependencies = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };

    if (Object.values(scripts).some((value) => typeof value === 'string' && hasFlareBaseCliScript(value))) {
      return true;
    }

    return ['flarebase', '@flarebase/cli', '@flarebase/shared'].some(
      (name) => typeof dependencies[name] === 'string',
    );
  } catch {
    return false;
  }
}

function findProjectRoot(startDir = resolve('.')): string {
  let dir = startDir;
  while (true) {
    if (existsSync(resolve(dir, 'Dockerfile'))) {
      return dir;
    }
    if (hasFlareBaseConfig(dir) || hasFlareBasePackageMarker(dir)) {
      return dir;
    }

    const parent = resolve(dir, '..');
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return startDir;
}

function buildDockerBuildArgs(options: { tag: string; cache: boolean }): string[] {
  const args = ['build', '-t', options.tag];
  if (!options.cache) {
    args.push('--no-cache');
  }
  args.push('.');
  return args;
}

function buildSyntheticDockerignore(sourceDockerignore: string): string {
  const preservedRules = existsSync(sourceDockerignore)
    ? readFileSync(sourceDockerignore, 'utf-8').replace(/\s+$/, '')
    : '';

  const requiredIncludes = [
    '# Preserve the generated bundle in the synthetic Docker context.',
    '!Dockerfile',
    '!.dockerignore',
    '!.flarebase',
    '!.flarebase/targets',
    '!.flarebase/targets/docker-app',
    '!.flarebase/targets/docker-app/**',
  ].join('\n');

  return preservedRules.length > 0
    ? `${preservedRules}\n\n${requiredIncludes}\n`
    : `${requiredIncludes}\n`;
}

function copyProjectDockerContextFiles(projectDir: string, contextDir: string): void {
  const sourceDir = resolve(projectDir, 'docker-context');
  if (!existsSync(sourceDir)) return;

  const reservedEntries = new Set(['dockerfile', '.dockerignore', '.flarebase']);
  for (const entry of readdirSync(sourceDir)) {
    if (reservedEntries.has(entry.toLowerCase())) continue;

    cpSync(join(sourceDir, entry), join(contextDir, entry), {
      recursive: true,
      force: true,
      dereference: false,
      verbatimSymlinks: true,
    });
  }
}

type DockerContextPublication = 'current' | 'export';

interface DockerBuildContext {
  projectDir: string;
  bundleDir: string;
  bundleGeneration: string;
  contextDir: string;
  contextGenerationId: string;
}

interface WithDockerBuildContextOptions {
  publication: DockerContextPublication;
  bundleCreator?: typeof createAppBundle;
  generationManagerFactory?: (projectDir: string) => DockerContextGenerationManager;
  bundleFinalizer?: (projectDir: string, stagingDir: string) => void;
}

function validateDockerBundleGeneration(
  workDir: string,
  bundle: CreateAppBundleResult,
): { bundleDir: string; generation: string } {
  const canonicalWorkDir = realpathSync(workDir);
  const expectedPointer = join(resolve(workDir), 'app');
  if (resolve(bundle.outputDir) !== expectedPointer) {
    throw new Error(`Docker app bundle returned an unexpected output pointer: ${bundle.outputDir}`);
  }
  if (resolve(bundle.manifestPath) !== join(expectedPointer, 'flarebase-app.json')) {
    throw new Error(`Docker app bundle returned an unexpected manifest pointer: ${bundle.manifestPath}`);
  }

  const pointerInfo = lstatSync(expectedPointer);
  if (!pointerInfo.isSymbolicLink()) {
    throw new Error(`Docker app bundle output must be an immutable generation symlink: ${expectedPointer}`);
  }

  const generationsDir = join(resolve(workDir), '.app.generations');
  const generationsInfo = lstatSync(generationsDir);
  if (!generationsInfo.isDirectory() || generationsInfo.isSymbolicLink()) {
    throw new Error(`Docker app bundle generation root must be a real directory: ${generationsDir}`);
  }
  const canonicalGenerationsDir = realpathSync(generationsDir);
  if (
    dirname(canonicalGenerationsDir) !== canonicalWorkDir
    || basename(canonicalGenerationsDir) !== '.app.generations'
  ) {
    throw new Error(`Docker app bundle generation root escapes its exact work directory: ${generationsDir}`);
  }

  const bundleDir = realpathSync(expectedPointer);
  const bundleInfo = lstatSync(bundleDir);
  if (
    !bundleInfo.isDirectory()
    || bundleInfo.isSymbolicLink()
    || dirname(bundleDir) !== canonicalGenerationsDir
  ) {
    throw new Error(`Docker app bundle pointer must resolve to one direct generation child: ${expectedPointer}`);
  }

  const generation = bundle.manifest?.generation;
  if (
    bundle.format !== 'app-bundle'
    || bundle.manifest?.format !== 'app-bundle'
    || typeof generation !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(generation)
  ) {
    throw new Error(`Docker app bundle returned an invalid generation manifest: ${expectedPointer}`);
  }
  if (!basename(bundleDir).startsWith(`${generation.slice('sha256:'.length)}-`)) {
    throw new Error(`Docker app bundle generation directory does not match its manifest: ${bundleDir}`);
  }

  const exactManifestPath = join(bundleDir, 'flarebase-app.json');
  const exactManifest = JSON.parse(readFileSync(exactManifestPath, 'utf-8')) as {
    schemaVersion?: unknown;
    format?: unknown;
    generation?: unknown;
  };
  if (
    exactManifest.schemaVersion !== 1
    || exactManifest.format !== 'app-bundle'
    || exactManifest.generation !== generation
  ) {
    throw new Error(`Docker app bundle generation manifest does not match the returned bundle: ${exactManifestPath}`);
  }

  return { bundleDir, generation };
}

function populateDockerBuildContext(
  projectDir: string,
  bundleDir: string,
  stagingDir: string,
): void {
  const sourceDockerfile = resolve(projectDir, 'Dockerfile');
  const sourceDockerignore = resolve(projectDir, '.dockerignore');
  mkdirSync(join(stagingDir, '.flarebase', 'targets'), { recursive: true });
  copyFileSync(sourceDockerfile, join(stagingDir, 'Dockerfile'));
  writeFileSync(join(stagingDir, '.dockerignore'), buildSyntheticDockerignore(sourceDockerignore));
  const bundledAppDir = join(stagingDir, '.flarebase', 'targets', 'docker-app');
  cpSync(bundleDir, bundledAppDir, {
    recursive: true,
    force: false,
    errorOnExist: true,
    dereference: false,
    verbatimSymlinks: true,
  });
  assertArtifactSymlinksContained(bundledAppDir);
  copyProjectDockerContextFiles(projectDir, stagingDir);
}

async function withDockerBuildContext<T>(
  projectDir: string,
  options: WithDockerBuildContextOptions,
  callback: (context: DockerBuildContext) => T | Promise<T>,
): Promise<T> {
  const manager = (options.generationManagerFactory ?? createDockerContextGenerationManager)(projectDir);
  manager.recoverLegacyCurrent();
  manager.collectGarbage();

  let lease: DockerContextLease | undefined;
  let result: T | undefined;
  let primaryError: unknown;
  let failed = false;
  try {
    lease = manager.createLease();
    const contextGenerationId = [
      'docker',
      process.pid,
      Date.now().toString(36),
      randomBytes(8).toString('hex'),
    ].join('-');
    lease = manager.setPlannedGeneration(lease, contextGenerationId);
    const workDir = manager.allocateBundleWork(lease);
    const bundleCreator = options.bundleCreator ?? createAppBundle;
    const bundleFinalizer = options.bundleFinalizer ?? finalizeDockerWrangler;
    const bundle = bundleCreator(projectDir, {
      outputDir: join(workDir, 'app'),
      overwrite: false,
      portableDependencies: true,
      dependencyProfile: 'docker',
      stagedGenerationFinalizer(stagingDir) {
        bundleFinalizer(projectDir, stagingDir);
      },
    });
    const exactBundle = validateDockerBundleGeneration(workDir, bundle);
    const contextGeneration = manager.publishGeneration(lease, (stagingDir) => {
      populateDockerBuildContext(projectDir, exactBundle.bundleDir, stagingDir);
    });
    const retainedBundleDir = join(
      contextGeneration.path,
      '.flarebase',
      'targets',
      'docker-app',
    );
    lease = options.publication === 'current'
      ? manager.publishCurrent(lease, contextGeneration)
      : manager.publishExport(lease, contextGeneration);
    result = await callback({
      projectDir,
      bundleDir: retainedBundleDir,
      bundleGeneration: exactBundle.generation,
      contextDir: contextGeneration.path,
      contextGenerationId: contextGeneration.id,
    });
  } catch (error) {
    failed = true;
    primaryError = error;
  }

  const cleanupErrors: unknown[] = [];
  if (lease) {
    try {
      lease = manager.markReleased(lease);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    manager.collectGarbage();
  } catch (error) {
    cleanupErrors.push(error);
  }

  if (failed) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [primaryError, ...cleanupErrors],
        'Docker build context work failed and lease cleanup did not finish.',
      );
    }
    throw primaryError;
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, 'Docker build context lease cleanup did not finish.');
  }
  return result as T;
}

function finalizeDockerWrangler(projectDir: string, outputDir: string): void {
  const configFile = FLAREBASE_CONFIG_FILES
    .map((name) => join(projectDir, name))
    .find((path) => existsSync(path));
  if (!configFile) {
    throw new Error(`No FlareBase config file found in ${projectDir}.`);
  }

  const config = loadConfigSafe(configFile, projectDir) as Record<string, unknown>;
  const wranglerPath = join(outputDir, 'wrangler.toml');
  const generatedPath = generateTempWranglerToml(wranglerPath, {
    bindings: resolveLocalDevBindings(config),
    requirePrimaryD1: true,
    triggerMode: 'preserve',
    runtimeMode: 'self-hosted',
    requiredCompatibilityFlags: RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS,
    ensureSelfHostRuntimeBindings: true,
  });

  if (!generatedPath) return;

  writeFileSync(wranglerPath, readFileSync(generatedPath, 'utf-8'), 'utf-8');
  rmSync(generatedPath, { force: true });
}

function buildDockerRunArgs(options: {
  tag: string;
  port: string;
  volume: string;
  detach: boolean;
  name: string;
  envFile?: string;
  deploymentId: string;
}): string[] {
  const args = [
    'run',
    '--name', options.name,
    '-p', `${options.port}:8787`,
    '--mount', dockerDataMount(options.volume),
    '--restart', 'unless-stopped',
  ];

  if (options.envFile) {
    args.push('--env-file', options.envFile);
  }
  args.push('--env', 'PERSIST_DIR=/data', '--env', `${DOCKER_DEPLOYMENT_ID}=${options.deploymentId}`);

  if (options.detach) {
    args.push('-d');
  }

  args.push(options.tag);
  return args;
}

function ensureEnvFileSecrets(filePath: string): {
  created: boolean;
  addedKeys: string[];
  deploymentId: string;
} {
  const created = !existsSync(filePath);
  const content = created ? '' : readFileSync(filePath, 'utf-8');
  const vars = created ? {} : parseEnvFile(filePath);
  const idLines = content.split(/\r?\n/).filter((line) => /^\s*FLAREBASE_DOCKER_DEPLOYMENT_ID\s*(?:=|$)/.test(line));
  const existingId = vars[DOCKER_DEPLOYMENT_ID];
  if (idLines.length > 1 || (idLines.length === 1 && !DOCKER_DEPLOYMENT_ID_PATTERN.test(existingId ?? ''))) {
    throw new Error(`${DOCKER_DEPLOYMENT_ID} must appear once as a 32-digit lowercase hexadecimal value.`);
  }
  if (vars.PERSIST_DIR !== undefined && vars.PERSIST_DIR !== '/data') {
    throw new Error('Docker persistence must be mounted at /data.');
  }
  const additions: string[] = [];
  const addedKeys: string[] = [];

  if (created) {
    additions.push(
      RELEASE_ENV_HEADER,
      '# Auto-generated by `npm run flarebase -- docker run`. Keep this file secret.',
      '',
    );
  }

  const managedSecrets: Array<[string, string]> = [
    ['JWT_USER_SECRET', randomBytes(32).toString('hex')],
    ['JWT_ADMIN_SECRET', randomBytes(32).toString('hex')],
    ['SERVICE_KEY', randomBytes(32).toString('hex')],
  ];

  for (const [key, generatedValue] of managedSecrets) {
    if (vars[key]) continue;
    additions.push(`${key}=${generatedValue}`);
    vars[key] = generatedValue;
    addedKeys.push(key);
  }
  const deploymentId = existingId ?? randomBytes(16).toString('hex');
  if (!existingId) {
    additions.push(`${DOCKER_DEPLOYMENT_ID}=${deploymentId}`);
    addedKeys.push(DOCKER_DEPLOYMENT_ID);
  }

  if (created) {
    writeFileSync(filePath, additions.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    return { created: true, addedKeys, deploymentId };
  }

  if (additions.length > 0) {
    chmodSync(filePath, 0o600);
    const separator = !content || content.endsWith('\n') ? '' : '\n';
    writeFileSync(filePath, `${separator}${additions.join('\n')}\n`, { flag: 'a' });
  }

  return { created: false, addedKeys, deploymentId };
}

function ensureReleaseEnvFile(projectDir: string, envFile?: string): {
  envFile: string;
  generatedEnvFile: boolean;
  generatedKeys: string[];
  deploymentId: string;
} {
  if (envFile) {
    const ensured = ensureEnvFileSecrets(envFile);
    return {
      envFile,
      generatedEnvFile: ensured.created,
      generatedKeys: ensured.addedKeys,
      deploymentId: ensured.deploymentId,
    };
  }

  const envReleasePath = resolve(projectDir, '.env.release');
  const ensured = ensureEnvFileSecrets(envReleasePath);
  if (!isQuiet()) {
    console.log(chalk.dim(`  Using ${envReleasePath}`));
  }
  return {
    envFile: envReleasePath,
    generatedEnvFile: ensured.created,
    generatedKeys: ensured.addedKeys,
    deploymentId: ensured.deploymentId,
  };
}

function printSelfHostingGuide(): void {
  console.log(chalk.yellow('📋 Self-hosting tips:'));
  console.log(chalk.dim('  • Backup:  docker volume inspect flarebase-data'));
  console.log(chalk.dim('  • Logs:    docker logs -f flarebase'));
  console.log(chalk.dim('  • Stop:    docker stop flarebase'));
  console.log(chalk.dim('  • HTTPS:   Use Caddy or Nginx as reverse proxy'));
  console.log(chalk.dim(`  • Guide:   ${SELF_HOSTING_GUIDE_URL}`));
}

export const _internals = {
  DOCKER_RUNTIME_HEALTH_TIMEOUT_MS,
  DOCKER_RUNTIME_HEALTH_PROBE_TIMEOUT_MS,
  findProjectRoot,
  buildDockerBuildArgs,
  buildDockerRunArgs,
  ensureEnvFileSecrets,
  verifyDockerVolume,
  assertProtectedDockerfile,
  assertProtectedDockerImage,
  consumesProtectedEntrypoint,
  runDockerProcess,
  withDockerBuildContext,
  isDockerDaemonResponsive,
};

export const dockerCommand = new Command('docker')
  .description('Docker self-hosting commands');

dockerCommand
  .command('build')
  .description('Build FlareBase Docker image')
  .option('-t, --tag <tag>', 'Image tag', 'flarebase:latest')
  .option('--no-cache', 'Build without cache')
  .option('--context-only', 'Prepare the portable Docker build context without invoking Docker')
  .action(async (options: { tag: string; cache: boolean; contextOnly?: boolean }) => {
    const projectDir = findProjectRoot();
    const dockerfilePath = resolve(projectDir, 'Dockerfile');
    if (!existsSync(dockerfilePath)) {
      raiseCliError({
        code: 'dockerfile_not_found',
        message: 'Dockerfile not found.',
        hint: 'Run the command from an FlareBase project directory with a Dockerfile.',
      });
    }
    try {
      assertProtectedDockerfile(readFileSync(dockerfilePath, 'utf-8'));
    } catch (error) {
      raiseCliError({
        code: 'docker_entrypoint_unprotected',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Use the protected FlareBase Dockerfile contract; raw Wrangler/custom command images are unsupported by `flarebase docker build`.',
      });
    }

    if (!options.contextOnly) {
      ensureDockerAvailable();
    }

    const args = buildDockerBuildArgs(options);
    let dockerFailed = false;
    let dockerFailure: unknown;
    let dockerContext: DockerBuildContext;
    try {
      dockerContext = await withDockerBuildContext(
        projectDir,
        { publication: options.contextOnly ? 'export' : 'current' },
        async (context) => {
          if (options.contextOnly) return context;

          if (!isQuiet()) {
            console.log(chalk.blue('🐳 Building FlareBase Docker image...'));
            console.log(chalk.dim(`  Tag: ${options.tag}`));
            console.log(chalk.dim(`  Bundle: ${context.bundleDir}`));
            console.log(chalk.dim(`  Context: ${context.contextDir}`));
            console.log();
          }

          try {
            await runDockerProcess(args, {
              cwd: context.contextDir,
              inheritOutput: !isJson(),
            });
            assertProtectedDockerImage(options.tag);
          } catch (error) {
            dockerFailed = true;
            dockerFailure = error;
            throw error;
          }
          return context;
        },
      );
    } catch (error) {
      if (dockerFailed) {
        const failure = extractCommandFailure(dockerFailure);
        raiseCliError({
          code: 'docker_build_failed',
          message: failure.message,
          hint: 'Inspect the Docker build context and Docker daemon logs, then retry.',
          details: {
            tag: options.tag,
            ...(failure.stderr ? { stderr: failure.stderr } : {}),
            ...(failure.stdout ? { stdout: failure.stdout } : {}),
          },
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      raiseCliError({
        code: 'docker_bundle_failed',
        message,
        hint: 'Run the command from an FlareBase app project with flarebase.config.ts, then retry `npm run flarebase -- docker build`.',
      });
    }

    if (options.contextOnly) {
      if (isJson()) {
        console.log(JSON.stringify({
          status: 'success',
          operation: 'build-context',
          tag: options.tag,
          projectDir,
          bundleDir: dockerContext.bundleDir,
          contextDir: dockerContext.contextDir,
        }));
        return;
      }

      console.log(chalk.green('✓ Docker build context prepared successfully!'));
      console.log(chalk.dim(`  Bundle generation: ${dockerContext.bundleGeneration}`));
      console.log(chalk.dim(`  Context: ${dockerContext.contextDir}`));
      console.log();
      console.log(chalk.dim('  Build with:'));
      console.log(`  ${chalk.cyan(`docker build -t ${options.tag} ${dockerContext.contextDir}`)}`);
      return;
    }

    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        operation: 'build',
        tag: options.tag,
        projectDir,
        bundleDir: dockerContext.bundleDir,
        contextDir: dockerContext.contextDir,
      }));
      return;
    }

    console.log();
    console.log(chalk.green('✓ Docker image built successfully!'));
    console.log();
    console.log(chalk.dim('  Run with:'));
    console.log(`  ${chalk.cyan('npm run flarebase -- docker run')}`);
    console.log(`  ${chalk.dim('or')}`);
    console.log(`  ${chalk.cyan(`docker run --env-file .env.release -p 8787:8787 --mount type=volume,source=flarebase-data,target=/data,volume-nocopy ${options.tag}`)}`);
  });

dockerCommand
  .command('run')
  .description('Run FlareBase in a Docker container')
  .option('-t, --tag <tag>', 'Image tag', 'flarebase:latest')
  .option('-p, --port <port>', 'Host port or bind address and port (for example 127.0.0.1:8787)', '8787')
  .option('-v, --volume <name>', 'Data volume name', 'flarebase-data')
  .option('-d, --detach', 'Run in background')
  .option('--name <name>', 'Container name', 'flarebase')
  .option('--replace', 'Replace an existing container with the same name (removes it first)')
  .option('--env-file <path>', 'Path to environment variables file (e.g. .env)')
  .option('--bootstrap-admin-email <email>', 'Bootstrap admin email to ensure for this container')
  .option('--bootstrap-admin-password-file <path>', 'Read the bootstrap admin password from a file')
  .option('--bootstrap-admin-password-stdin', 'Read the bootstrap admin password from stdin')
  .action(async (options: {
    tag: string;
    port: string;
    volume: string;
    detach: boolean;
    name: string;
    replace?: boolean;
    envFile?: string;
    bootstrapAdminEmail?: string;
    bootstrapAdminPasswordFile?: string;
    bootstrapAdminPasswordStdin?: boolean;
  }) => {
    const projectDir = findProjectRoot();
    let envInfo: ReturnType<typeof ensureReleaseEnvFile>;
    try {
      dockerDataMount(options.volume);
      envInfo = ensureReleaseEnvFile(projectDir, options.envFile);
    } catch (error) {
      raiseCliError({
        code: 'docker_persistence_configuration_invalid',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Use a named volume and keep the original deployment ID in the environment file for recreation.',
      });
    }
    options.envFile = envInfo.envFile;
    let bootstrapAdminEmail = options.bootstrapAdminEmail
      ? normalizeAdminEmail(options.bootstrapAdminEmail)
      : '';

    if (!bootstrapAdminEmail) {
      if (process.stdin.isTTY && !isNonInteractive() && !isJson()) {
        bootstrapAdminEmail = normalizeAdminEmail(await promptValue('Bootstrap admin email: ', false, {
          field: 'bootstrapAdminEmail',
          hint: 'Rerun with --bootstrap-admin-email <email>.',
          message: 'A bootstrap admin email is required for Docker production runs.',
        }));
      } else {
        raiseNeedsInput({
          code: 'bootstrap_admin_email_required',
          field: 'bootstrapAdminEmail',
          message: 'A bootstrap admin email is required for Docker production runs.',
          hint: 'Provide --bootstrap-admin-email <email> when running non-interactively.',
        });
      }
    }
    validateAdminEmail(bootstrapAdminEmail);

    ensureDockerAvailable();
    assertImageExists(options.tag);
    let image: ProtectedDockerImage;
    try {
      image = assertProtectedDockerImage(options.tag);
    } catch (error) {
      raiseCliError({
        code: 'docker_entrypoint_unprotected',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Rebuild the image with `npm run flarebase -- docker build`; raw/custom commands are not a protected FlareBase runtime.',
      });
    }

    const existing = dockerContainerExists(options.name);
    if (existing && !options.replace) {
      raiseCliError({
        code: 'docker_container_exists',
        message: `A container named "${options.name}" already exists.`,
        hint: 'Stop and remove it, choose a different --name, or pass --replace to recreate it on its verified volume.',
      });
    }
    let priorContainer: ReturnType<typeof readContainerStorage> | undefined;
    try {
      priorContainer = existing ? readContainerStorage(options.name) : undefined;
      if (priorContainer && priorContainer.volume !== options.volume) {
        throw new Error('The existing container does not use the requested named volume at /data.');
      }
      if (verifyDockerVolume(image, envInfo.deploymentId, options.volume) !== 'owned' && priorContainer) {
        throw new Error('Replacement requires an existing volume owned by this FlareBase deployment.');
      }
    } catch (error) {
      raiseCliError({
        code: 'docker_volume_preflight_failed',
        message: extractCommandFailure(error).message,
        hint: 'Reuse the deployment’s original env file and volume, or use an empty, dedicated volume for a new deployment. No container was replaced.',
      });
    }

    const envVars = options.envFile ? parseEnvFile(options.envFile) : {};
    const serviceKey = envVars.SERVICE_KEY;
    if (!serviceKey) {
      raiseCliError({
        code: 'docker_service_key_missing',
        message: 'Docker runtime environment did not contain a SERVICE_KEY after secret setup.',
        hint: 'Check the env file and rerun `npm run flarebase -- docker run`.',
      });
    }

    if (priorContainer) {
      try {
        execFileSync('docker', ['rm', '-f', priorContainer.id], { stdio: 'ignore' });
      } catch (error) {
        const failure = extractCommandFailure(error);
        raiseCliError({
          code: 'docker_container_replace_failed',
          message: `Failed to remove existing container "${options.name}": ${failure.message}`,
          hint: 'Inspect the existing container and retry.',
        });
      }
    }

    if (!isQuiet()) {
      console.log(chalk.blue('🐳 Starting FlareBase container...'));
      console.log(chalk.dim(`  Image: ${options.tag}`));
      console.log(chalk.dim(`  Port:  ${options.port}:8787`));
      console.log(chalk.dim(`  Data:  ${options.volume}:/data`));
      if (options.envFile) {
        console.log(chalk.dim(`  Env:   ${options.envFile}`));
      }
      if (envInfo.generatedEnvFile || envInfo.generatedKeys.length > 0) {
        const label = envInfo.generatedEnvFile ? 'Created env file with' : 'Added';
        console.log(chalk.dim(`  ${label} managed values: ${envInfo.generatedKeys.join(', ')}`));
      }
      console.log();
    }

    const args = buildDockerRunArgs({
      tag: image.id,
      port: options.port,
      volume: options.volume,
      detach: true,
      name: options.name,
      envFile: options.envFile,
      deploymentId: envInfo.deploymentId,
    });

    try {
      await runDockerProcess(args, {
        inheritOutput: !isJson(),
      });
    } catch (error) {
      const failure = extractCommandFailure(error);
      raiseCliError({
        code: 'docker_run_failed',
        message: failure.message,
        hint: 'Check the image tag, port/volume settings, and Docker logs, then retry.',
        details: {
          name: options.name,
          tag: options.tag,
          ...(failure.stderr ? { stderr: failure.stderr } : {}),
          ...(failure.stdout ? { stdout: failure.stdout } : {}),
        },
      });
    }

    const publishAddress = options.port.includes(':') ? options.port : `127.0.0.1:${options.port}`;
    const probeAddress = publishAddress.replace(/^0\.0\.0\.0:/, '127.0.0.1:').replace(/^\[::\]:/, '[::1]:');
    const dashboardUrl = `http://${probeAddress}/admin`;
    const healthProtocol = envVars.LOCAL_PROTOCOL === 'https' ? 'https' : 'http';
    const healthUrl = `${healthProtocol}://${probeAddress}/__flarebase/health`;
    const baseUrl = `http://${probeAddress}`;

    const waitForHealthy = async (): Promise<void> => {
      // Large application bundles and emulated/NAS architectures can spend
      // well over 20 seconds in Wrangler startup before workerd is ready.
      // Keep the probe bounded, but do not report a healthy slow container as
      // failed while its first schema initialization is still progressing.
      const deadline = Date.now() + DOCKER_RUNTIME_HEALTH_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const response = await fetch(healthUrl, {
            signal: AbortSignal.timeout(DOCKER_RUNTIME_HEALTH_PROBE_TIMEOUT_MS),
          });
          if (response.ok) return;
        } catch {
          // Container still starting.
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      }
      raiseCliError({
        code: 'docker_health_timeout',
        message: 'Docker container started, but the FlareBase runtime did not become healthy in time.',
        hint: `Check the container logs with \`docker logs ${options.name}\` and retry.`,
      });
    };

    await waitForHealthy();

    const bootstrapAdminResult: EnsureBootstrapAdminResult = await ensureBootstrapAdmin({
      url: baseUrl,
      serviceKey,
      email: bootstrapAdminEmail,
      passwordFile: options.bootstrapAdminPasswordFile,
      passwordStdin: options.bootstrapAdminPasswordStdin,
      emailPromptHint: 'Rerun with --bootstrap-admin-email <email>.',
      emailRequiredMessage: 'A bootstrap admin email is required for Docker production runs.',
      passwordPromptHint: 'Use --bootstrap-admin-password-file <path> or pipe the password with --bootstrap-admin-password-stdin in CI/CD.',
      passwordRequiredMessage: 'A bootstrap admin password is required to create the first admin account.',
    });

    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        operation: 'run',
        // The container is always started with `docker run -d`, but the CLI
        // only returns immediately (vs. streaming logs) when the user passed
        // -d, so report that user-facing choice.
        detached: !!options.detach,
        name: options.name,
        tag: options.tag,
        port: options.port,
        volume: options.volume,
        envFile: options.envFile,
        generatedEnvFile: envInfo.generatedEnvFile,
        dashboardUrl,
        healthUrl,
        bootstrapAdmin: bootstrapAdminResult.status,
      }));
      return;
    }

    console.log(chalk.green('✓ FlareBase container started!'));
    if (bootstrapAdminResult.status === 'created') {
      console.log(chalk.green('✓'), `Bootstrap admin created for ${bootstrapAdminResult.admin.email}`);
    } else if (bootstrapAdminResult.status === 'already-configured') {
      console.log(chalk.green('✓'), `Bootstrap admin already configured for ${bootstrapAdminResult.admin.email}`);
    } else {
      const knownAdmins = bootstrapAdminResult.admins.map((admin) => admin.email).join(', ');
      console.log(chalk.yellow('⚠'), 'Admin bootstrap skipped because admin accounts already exist.');
      console.log(chalk.dim(`  Existing admins: ${knownAdmins}`));
      if (bootstrapAdminResult.requestedEmail) {
        console.log(chalk.dim(`  Requested bootstrap email: ${bootstrapAdminResult.requestedEmail}`));
      }
    }
    console.log();
    console.log(chalk.dim('  Admin:    '), chalk.cyan(dashboardUrl));
    console.log(chalk.dim('  Health:   '), chalk.cyan(healthUrl));
    console.log();
    printSelfHostingGuide();

    if (!options.detach) {
      console.log();
      console.log(chalk.dim('  Streaming container logs. Press Ctrl+C to stop viewing logs; the container will keep running.'));
      try {
        await runDockerProcess(['logs', '-f', options.name], {
          inheritOutput: true,
        });
      } catch {
        // Stopping log streaming should not be treated as a failed startup.
      }
    }
  });
