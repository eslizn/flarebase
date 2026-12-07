import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const { version, engines } = readJson(join(repository, 'package.json'));
const workspaces = [
  { path: 'packages/shared', entry: '.', files: ['dist', 'src'] },
  { path: 'packages/server', files: ['openapi.json'] },
  { path: 'packages/cli', entry: './tooling', files: ['dist'] },
  { path: 'packages/plugins/core', entry: './plugin', files: ['dist'] },
  ...['core', 'web', 'admin', 'ssr', 'auth-ui-react'].map((name) => ({
    path: `packages/sdk/js/packages/${name}`,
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

function addVersion(dependencies, name, version) {
  if (dependencies[name] && dependencies[name] !== version) {
    throw new Error(`Conflicting release dependencies for ${name}: ${dependencies[name]} and ${version}`);
  }
  dependencies[name] = version;
}

function copyPackageFiles(workspace, destination) {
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
    cpSync(resolve(repository, workspace.path, runtime.dashboard), join(destination, dashboard), { recursive: true });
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
  const source = readFileSync(join(repository, 'packages/sdk/js/src/index.ts'), 'utf8');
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

const target = process.argv[2];
if (!target) throw new Error('Usage: node scripts/package-release.mjs <empty-output-directory>');
const output = resolve(target);
mkdirSync(output, { recursive: true });
if (readdirSync(output).length) throw new Error(`Release directory is not empty: ${output}`);
// npm's Git installer re-packs the checkout. A top-level node_modules bundle
// can disappear during that step; keep private modules in a regular payload
// directory next to their public wrappers, with normal Node resolution.
const privateModules = join(output, 'payload', 'node_modules');

const workspaceVersions = new Map(workspaces.map(({ manifest }) => [manifest.name, manifest.version]));
const dependencies = {};
const peers = {};
const exports = { './package.json': './package.json' };

for (const workspace of workspaces) {
  const { manifest } = workspace;
  if (manifest.version !== version) {
    throw new Error(`${manifest.name} has version ${manifest.version}; expected release version ${version}.`);
  }
  const packageDependencies = {};
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const version = workspaceVersions.get(name)
      ?? readJson(join(repository, workspace.path, 'node_modules', name, 'package.json')).version;
    addVersion(packageDependencies, name, version);
    if (!workspaceVersions.has(name)) addVersion(dependencies, name, version);
  }
  for (const [name, version] of Object.entries(manifest.peerDependencies ?? {})) {
    addVersion(peers, name, version);
  }

  const destination = join(privateModules, manifest.name);
  mkdirSync(destination, { recursive: true });
  const flarebaseRuntime = copyPackageFiles(workspace, destination);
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
  name: 'flarebase',
  version,
  private: true,
  type: 'module',
  license: 'MIT',
  engines,
  files: ['payload', 'build-info.json'],
  exports,
  dependencies,
  peerDependencies: peers,
  peerDependenciesMeta: Object.fromEntries(Object.keys(peers).map((name) => [name, { optional: true }])),
});
writeJson(join(output, 'build-info.json'), {
  version,
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim(),
});
cpSync(join(repository, 'LICENSE'), join(output, 'LICENSE'));
console.log(`FlareBase ${version} package staged at ${output}`);
