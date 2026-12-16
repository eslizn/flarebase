import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
    encoding: 'utf8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (capture && result.stdout) process.stderr.write(result.stdout);
    throw new Error(`${command} failed (${result.signal ?? result.status}).`);
  }
  return result.stdout;
}

function modulePath(name) {
  if (!name || isAbsolute(name) || name.includes('\\') || normalize(name) !== name
    || name.split('/').some((part) => part.startsWith('.'))) {
    throw new Error(`Unsupported Worker module name: ${name}`);
  }
  return `worker/${name}`;
}

async function extractWorker(uploadPath, imageDir) {
  // Wrangler --outfile writes the multipart upload, not a JavaScript file.
  const data = readFileSync(uploadPath);
  const lineEnd = data.indexOf('\r\n');
  const firstLine = data.subarray(0, lineEnd).toString();
  if (lineEnd < 0 || !/^--[A-Za-z0-9_-]+$/.test(firstLine)) {
    throw new Error('Unexpected Wrangler upload format.');
  }
  const form = await new Response(data, {
    headers: { 'content-type': `multipart/form-data; boundary=${firstLine.slice(2)}` },
  }).formData();
  const metadata = JSON.parse(form.get('metadata'));
  const main = modulePath(metadata.main_module);
  for (const [name, part] of form) {
    if (name === 'metadata' || name.endsWith('.map')) continue;
    if (!(part instanceof File)) throw new Error(`Unexpected non-file upload part: ${name}`);
    const destination = join(imageDir, modulePath(name));
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, new Uint8Array(await part.arrayBuffer()), { flag: 'wx' });
  }
  if (!existsSync(join(imageDir, main))) throw new Error('Wrangler upload did not contain its Worker entry point.');
  const entry = 'worker/self-host-entry.mjs';
  const appModule = JSON.stringify(`./${main.slice('worker/'.length)}`);
  writeFileSync(join(imageDir, entry), `
import app from ${appModule};
export * from ${appModule};

export default {
  ...app,
  fetch(request, env, ctx) {
    // Behind a TLS terminator, use the configured origin, never client-supplied
    // forwarding headers. The proxy must preserve Host and own the public port.
    const publicOrigin = env.FLAREBASE_WORKERD_PUBLIC_ORIGIN;
    if (!publicOrigin) return app.fetch(request, env, ctx);
    const url = new URL(request.url);
    const expected = new URL(publicOrigin);
    url.protocol = expected.protocol;
    if (url.host !== expected.host) return new Response('Unexpected Host', { status: 421 });
    return app.fetch(new Request(url, request), env, ctx);
  },
};
`, { flag: 'wx' });
  return { main: entry, date: metadata.compatibility_date, flags: metadata.compatibility_flags };
}

async function build(output) {
  const project = process.cwd();
  const target = resolve(project, output);
  if (existsSync(target)) throw new Error(`Output already exists: ${target}. Choose an empty new path.`);
  const config = readJson(new URL('./workerd.json', import.meta.url));
  if (Object.keys(config.vars ?? {}).length > 0) {
    throw new Error('Keep vars out of workerd.json. Set runtime variables in the mounted config instead.');
  }
  const require = createRequire(join(project, 'package.json'));
  const wrangler = join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js');
  mkdirSync(dirname(target), { recursive: true });
  const scratch = mkdtempSync(join(dirname(target), '.workerd-'));
  try {
    const result = JSON.parse(run('npm', [
      'run', '--silent', 'flarebase', '--', '--json', '--non-interactive', 'deploy', '--dry-run',
    ], true));
    if (result.status !== 'dry-run' || typeof result.bundleDir !== 'string') {
      throw new Error('FlareBase did not return a staged deploy bundle.');
    }
    const bundle = resolve(project, result.bundleDir);
    const image = join(scratch, 'image');
    mkdirSync(image);
    const upload = join(scratch, 'worker.multipart');
    run(process.execPath, [
      wrangler, 'deploy', '--dry-run', '--no-autoconfig', '--config', join(bundle, 'wrangler.toml'),
      '--outfile', upload,
    ]);
    const worker = await extractWorker(upload, image);
    cpSync(join(bundle, '.flarebase/runtime/server/app-assets'), join(image, 'assets'), { recursive: true });
    writeFileSync(join(image, 'wrangler.json'), `${JSON.stringify({
      ...config,
      main: worker.main,
      compatibility_date: worker.date,
      compatibility_flags: worker.flags,
      no_bundle: true,
      assets: { directory: 'assets', binding: 'ASSETS', run_worker_first: true },
    }, null, 2)}\n`);
    renameSync(image, target);
    console.log(`Prepared workerd image context: ${target}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function runtimeConfig(context, envFile, output) {
  const image = realpathSync(context);
  const target = join(realpathSync(dirname(resolve(output))), basename(output));
  if (target === image || target.startsWith(image + sep)) {
    throw new Error('Write runtime config outside the Docker build context.');
  }
  const config = readJson(join(image, 'wrangler.json'));
  const vars = parseEnv(readFileSync(envFile, 'utf8'));
  if (vars.FLAREBASE_RUNTIME_MODE !== undefined) {
    throw new Error('Do not set FLAREBASE_RUNTIME_MODE in self-hosted workerd runtime config.');
  }
  const required = ['JWT_USER_SECRET', 'JWT_ADMIN_SECRET', 'SERVICE_KEY'];
  const values = required.map((key) => vars[key]?.trim() ?? '');
  if (values.some((value) => value.length < 32) || new Set(values).size !== required.length) {
    throw new Error(`Supply independent secrets of at least 32 characters: ${required.join(', ')}.`);
  }
  const origin = vars.FLAREBASE_WORKERD_PUBLIC_ORIGIN;
  if (origin !== undefined && (!origin.startsWith('https://') || origin !== URL.parse(origin)?.origin)) {
    throw new Error('FLAREBASE_WORKERD_PUBLIC_ORIGIN must be a bare canonical HTTPS origin, without a trailing slash.');
  }
  writeFileSync(target, `${JSON.stringify({ ...config, vars }, null, 2)}\n`, {
    flag: 'wx', mode: 0o600,
  });
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'build' && args.length === 1) {
    await build(args[0]);
  } else if (command === 'runtime-config' && args.length === 3) {
    runtimeConfig(...args);
  } else {
    throw new Error('Usage: prepare.mjs build <context-dir> | runtime-config <context-dir> <env-file> <new-output-file>');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
