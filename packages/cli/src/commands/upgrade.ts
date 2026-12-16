import { execFileSync } from 'node:child_process';
import { Command } from 'commander';
import { raiseCliError } from '../lib/agent-contract.js';
import { findAppProjectRoot } from '../lib/app-bundle.js';
import { isJson } from '../lib/cli-context.js';
import { npmCommand } from '../lib/npm.js';
import { readFrameworkPackage, type FrameworkPackageSpec } from '../lib/project-runtime.js';

/** Change the ref of an existing Git dependency to an explicit release tag. */
export function gitReleaseDependency(dependency: string, tag: string): string {
  if (!/^git\+(?:ssh|https|file):\/\//.test(dependency)) {
    throw new Error('Add a FlareBase Git URL to package.json dependencies before upgrading.');
  }
  if (!/^v\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(tag)) {
    throw new Error('Provide a version tag such as v1.0.0.');
  }
  return `${dependency.split('#', 1)[0]}#${tag}`;
}

export function resolveUpgradeDependency(
  pkg: FrameworkPackageSpec | undefined,
  target: string,
): { name: string; spec: string } {
  if (!pkg) {
    throw new Error('Add @eslizn/flarebase to package.json dependencies before upgrading.');
  }
  if (/^git\+(?:ssh|https|file):\/\//.test(pkg.spec)) {
    return { name: pkg.name, spec: gitReleaseDependency(pkg.spec, target) };
  }
  const trimmed = target.trim();
  if (!trimmed) {
    throw new Error('Provide a release version or tag (e.g. 1.0.0, v1.0.0, or canary).');
  }
  if (/^v\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(trimmed)) {
    return { name: pkg.name, spec: trimmed.slice(1) };
  }
  if (/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(trimmed) || /^[a-z][a-z0-9._-]*$/i.test(trimmed)) {
    return { name: pkg.name, spec: trimmed };
  }
  throw new Error('Provide a valid semver version or npm dist-tag such as 1.0.0 or canary.');
}

export const upgradeCommand = new Command('upgrade')
  .alias('up')
  .description('Switch FlareBase to a published release version or Git release tag')
  .argument('[tag]', 'Release version, npm tag, or Git tag')
  .option('--target <tag>', 'Release version, npm tag, or Git tag')
  .option('--check', 'Show the selected version without installing it')
  .action((tag: string | undefined, options: { target?: string; check?: boolean }) => {
    const projectDir = findAppProjectRoot();
    const target = tag ?? options.target ?? '';
    try {
      const resolved = resolveUpgradeDependency(readFrameworkPackage(projectDir), target);
      if (!options.check) {
        const npmEntry = process.env.npm_execpath;
        const command = npmEntry ? process.execPath : npmCommand();
        const args = ['install', '--save-exact', `${resolved.name}@${resolved.spec}`];
        execFileSync(command, npmEntry ? [npmEntry, ...args] : args, {
          cwd: projectDir,
          stdio: isJson() ? ['ignore', 'ignore', 'inherit'] : 'inherit',
          ...(!npmEntry && /\.cmd$/i.test(command) ? { shell: true as const } : {}),
        });
      }

      if (isJson()) {
        console.log(JSON.stringify({ status: 'success', operation: 'upgrade', target, check: !!options.check }));
      } else {
        console.log(options.check ? `Selected FlareBase release ${target}.` : `Installed FlareBase release ${target}.`);
      }
    } catch (error) {
      raiseCliError({
        code: 'upgrade_failed',
        message: error instanceof Error ? error.message.split('\n', 1)[0] : 'Upgrade failed.',
        hint: 'Run npm run flarebase -- upgrade <version-or-tag> with a published release version or tag.',
      });
    }
  });
