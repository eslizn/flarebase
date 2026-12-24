import { buildWorkspace } from './build-workspace.mjs';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const { version: baseVersion, engines } = readJson(join(repository, 'package.json'));
const workspaces = [
  { path: 'packages/shared', entry: '.', files: ['dist', 'src'] },
  { path: 'packages/server', files: ['openapi.json'] },
  { path: 'packages/cli', entry: './tooling', files: ['dist'] },
  { path: 'packages/plugins/core', entry: './plugin', files: ['dist'] },
  ...['core', 'web', 'admin', 'ssr', 'auth-ui-react'].map((name) => ({
    path: `packages/sdk/${name}`,
    entry: `./${name}`,
    files: ['dist'],
  })),
  { path: 'packages/sdk/react-native', entry: './react-native', files: ['dist'] },
].map((workspace) => ({
  ...workspace,
  manifest: readJson(join(repository, workspace.path, 'package.json')),
}));

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const BUSINESS_README_PATHS = [
  'packages/shared/README.md',
  'packages/server/README.md',
  'packages/sdk/web/README.md',
  'packages/sdk/admin/README.md',
  'packages/sdk/ssr/README.md',
  'packages/sdk/core/README.md',
  'packages/sdk/auth-ui-react/README.md',
  'packages/sdk/react-native/README.md',
  'packages/cli/README.md',
  'packages/plugins/core/README.md',
  'apps/dashboard/README.md',
];

export function businessReadme(repositoryRoot) {
  return `${BUSINESS_README_PATHS.map((relativePath) => {
    const body = readFileSync(join(repositoryRoot, relativePath), 'utf8').trim();
    const { name } = readJson(join(repositoryRoot, dirname(relativePath), 'package.json'));
    const title = `# ${name}`;
    return body.startsWith(title) ? body : `${title}\n\n${body}`;
  }).join('\n\n')}\n`;
}

function addVersion(dependencies, name, version) {
  if (dependencies[name] && dependencies[name] !== version) {
    throw new Error(`Conflicting release dependencies for ${name}: ${dependencies[name]} and ${version}`);
  }
  dependencies[name] = version;
}

function copyPackageFiles(workspace, destination, dashboardSource) {
  const runtime = workspace.manifest.flarebaseRuntime;
  const files = runtime ? [...workspace.files, runtime.source] : workspace.files;
  for (const file of files) {
    cpSync(join(repository, workspace.path, file), join(destination, file), {
      recursive: true,
      filter: (source) => basename(source) !== '__tests__' && !/\.(test|bench)\.[cm]?tsx?$/.test(source),
    });
  }
  if (runtime) {
    const dashboard = 'admin-build';
    cpSync(dashboardSource, join(destination, dashboard), { recursive: true });
    return { ...runtime, dashboard };
  }
}

function writeEntry(output, workspace, exports) {
  const { entry, manifest } = workspace;
  if (!entry) return;

  const entryName = entry === '.' ? 'index' : entry.slice(2);
  const filename = `./payload/entries/${entryName}`;
  mkdirSync(dirname(join(output, filename)), { recursive: true });
  const specifier = JSON.stringify(manifest.name);
  const upstreamExport = manifest.exports?.['.'];
  const specifiers = workspace.path === 'packages/cli' ? '{ run }' : '*';
  writeFileSync(join(output, `${filename}.js`), `export ${specifiers} from ${specifier};\n`);
  writeFileSync(join(output, `${filename}.d.ts`), `export ${specifiers} from ${specifier};\n`);
  exports[entry] = { types: `${filename}.d.ts`, import: `${filename}.js` };

  if (upstreamExport?.require) {
    writeFileSync(join(output, `${filename}.cjs`), `module.exports = require(${specifier});\n`);
    exports[entry].require = `${filename}.cjs`;
  }
  if (manifest.exports?.['./styles.css']) {
    const stylesheet = `./payload/entries/${entryName}.css`;
    cpSync(join(repository, workspace.path, manifest.exports['./styles.css']), join(output, stylesheet));
    exports[`${entry}/styles.css`] = stylesheet;
  }
}

function writeSdkCompatibilityEntry(output, exports, peerNames) {
  const entry = './payload/entries/sdk';
  const source = readFileSync(join(repository, 'packages/sdk/src/index.ts'), 'utf8');
  writeFileSync(join(output, `${entry}.js`), source);
  writeFileSync(join(output, `${entry}.d.ts`), source);

  // Keep a CJS build of the aggregate SDK entry while the role packages stay ESM-only.
  const { buildSync } = createRequire(join(repository, 'packages/cli/package.json'))('esbuild');
  buildSync({
    stdin: { contents: source, resolveDir: dirname(join(output, entry)), loader: 'ts' },
    outfile: join(output, `${entry}.cjs`),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node26',
    external: peerNames,
  });
  exports['./sdk'] = { types: `${entry}.d.ts`, import: `${entry}.js`, require: `${entry}.cjs` };
}

const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
const rawArgs = process.argv.slice(2);
let packageName = process.env.FLAREBASE_PACKAGE_NAME?.trim() || '@eslizn/flarebase';
let releaseVersion = process.env.FLAREBASE_RELEASE_VERSION?.trim() || baseVersion;
let target = '';
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--name') {
    packageName = rawArgs[++i] ?? '';
    if (!packageName) throw new Error('Missing value for --name');
  } else if (arg.startsWith('--name=')) {
    packageName = arg.slice('--name='.length);
    if (!packageName) throw new Error('Missing value for --name');
  } else if (arg === '--version') {
    releaseVersion = rawArgs[++i] ?? '';
    if (!releaseVersion) throw new Error('Missing value for --version');
  } else if (arg.startsWith('--version=')) {
    releaseVersion = arg.slice('--version='.length);
    if (!releaseVersion) throw new Error('Missing value for --version');
  } else if (arg.startsWith('-')) {
    throw new Error(`Unknown option: ${arg}`);
  } else if (!target) {
    target = arg;
  } else {
    throw new Error(`Unexpected positional argument: ${arg}`);
  }
}
if (!target) {
  throw new Error('Usage: node scripts/package-release.mjs <empty-output-directory> [--name <pkg>] [--version <semver>]');
}
const output = resolve(target);
mkdirSync(output, { recursive: true });
if (readdirSync(output).length) throw new Error(`Release directory is not empty: ${output}`);
buildWorkspace(workspaces.map(({ manifest }) => manifest.name));
const dashboardRoot = join(repository, 'apps/dashboard');
const dashboardSource = join(dashboardRoot, readJson(join(dashboardRoot, 'package.json')).flarebaseAssets);
readFileSync(join(dashboardSource, 'index.html'));
// Keep private workspace packages under payload/node_modules so normal Node resolution works
// without relying on npm shipping a top-level node_modules directory inside the tarball.
const privateModules = join(output, 'payload', 'node_modules');

const workspaceVersions = new Map(workspaces.map(({ manifest }) => [manifest.name, manifest.version]));
const dependencies = {};
const peers = {};
const exports = { './package.json': './package.json' };

for (const workspace of workspaces) {
  const { manifest } = workspace;
  if (manifest.version !== baseVersion) {
    throw new Error(`${manifest.name} has version ${manifest.version}; expected release version ${baseVersion}.`);
  }
  const packageDependencies = {};
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const depVersion = workspaceVersions.get(name)
      ?? readJson(join(repository, workspace.path, 'node_modules', name, 'package.json')).version;
    addVersion(packageDependencies, name, depVersion);
    if (!workspaceVersions.has(name)) addVersion(dependencies, name, depVersion);
  }
  for (const [name, depVersion] of Object.entries(manifest.peerDependencies ?? {})) {
    addVersion(peers, name, depVersion);
  }

  const destination = join(privateModules, manifest.name);
  mkdirSync(destination, { recursive: true });
  const flarebaseRuntime = copyPackageFiles(workspace, destination, dashboardSource);
  writeJson(join(destination, 'package.json'), {
    name: manifest.name,
    version: manifest.version,
    private: true,
    type: manifest.type,
    main: manifest.main,
    exports: manifest.exports,
    flarebaseRuntime,
    sideEffects: manifest.sideEffects,
    dependencies: packageDependencies,
    peerDependencies: manifest.peerDependencies,
    peerDependenciesMeta: manifest.peerDependenciesMeta,
  });
  writeEntry(output, workspace, exports);
}
writeSdkCompatibilityEntry(output, exports, Object.keys(peers));

writeJson(join(output, 'package.json'), {
  name: packageName,
  version: releaseVersion,
  type: 'module',
  license: 'MIT',
  repository: {
    type: 'git',
    url: 'https://github.com/eslizn/flarebase.git',
  },
  publishConfig: {
    registry: 'https://npm.pkg.github.com',
  },
  engines,
  files: ['payload', 'build-info.json', 'README.md'],
  exports,
  dependencies,
  peerDependencies: peers,
  peerDependenciesMeta: Object.fromEntries(Object.keys(peers).map((name) => [name, { optional: true }])),
});
writeJson(join(output, 'build-info.json'), {
  version: releaseVersion,
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim(),
});
cpSync(join(repository, 'LICENSE'), join(output, 'LICENSE'));
writeFileSync(join(output, 'README.md'), businessReadme(repository));
console.log(`${packageName} ${releaseVersion} package staged at ${output}`);
}
