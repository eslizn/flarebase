import { execFileSync } from 'node:child_process';
import { Command } from 'commander';
import { raiseCliError } from '../lib/agent-contract.js';
import { findAppProjectRoot } from '../lib/app-bundle.js';
import { isJson } from '../lib/cli-context.js';
import { readFrameworkDependency } from '../lib/project-runtime.js';

/** Change the ref of an existing Git dependency to an explicit release tag. */
export function gitReleaseDependency(dependency: string, tag: string): string {
  if (!/^git\+(?:ssh|https|file):\/\//.test(dependency)) {
    throw new Error('Add a FlareBase Git URL to package.json dependencies before upgrading.');
  }
  if (!/^v\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(tag)) {
    throw new Error('Provide a version tag such as v0.5.0.');
  }
  return `${dependency.split('#', 1)[0]}#${tag}`;
}

export const upgradeCommand = new Command('upgrade')
  .alias('up')
  .description('Switch FlareBase to a Git release tag')
  .argument('[tag]', 'Git release tag')
  .option('--target <tag>', 'Git release tag')
  .option('--check', 'Show the selected tag without installing it')
  .action((tag: string | undefined, options: { target?: string; check?: boolean }) => {
    const projectDir = findAppProjectRoot();
    const target = tag ?? options.target ?? '';
    try {
      const dependency = gitReleaseDependency(readFrameworkDependency(projectDir) ?? '', target);
      if (!options.check) {
        const npmEntry = process.env.npm_execpath;
        const args = ['install', '--save-exact', `flarebase@${dependency}`];
        execFileSync(npmEntry ? process.execPath : 'npm', npmEntry ? [npmEntry, ...args] : args, {
          cwd: projectDir,
          stdio: isJson() ? ['ignore', 'ignore', 'inherit'] : 'inherit',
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
        hint: 'Run npm run flarebase -- upgrade <tag> with a published version and Git read access.',
      });
    }
  });
