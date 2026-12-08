import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const DIST_REF = 'refs/heads/dist/master';
const sha = /^[0-9a-f]{40}$/;

function runGit(args, env = process.env) {
  const result = spawnSync('git', args, { encoding: 'utf8', env });
  if (result.error) throw result.error;
  return result;
}

function requireSuccess(result, operation) {
  if (result.status !== 0) {
    throw new Error(`${operation} failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function git(...args) {
  return requireSuccess(runGit(args), `git ${args[0]}`);
}

function remoteTip() {
  const line = git('ls-remote', '--refs', 'origin', DIST_REF);
  if (!line) return '';
  const [tip, ref] = line.split('\t');
  if (!sha.test(tip) || ref !== DIST_REF) throw new Error('Unexpected remote canary ref.');
  return tip;
}

function fetchCommit(remote, ref) {
  git('fetch', '--no-tags', '--', remote, ref);
  return git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
}

function packageSource(commit) {
  let source;
  try {
    source = JSON.parse(git('show', `${commit}:build-info.json`)).sourceCommit;
  } catch (error) {
    throw new Error(`Could not read source provenance from package ${commit}.`, { cause: error });
  }
  if (typeof source !== 'string' || !sha.test(source)) {
    throw new Error(`Package ${commit} has invalid source provenance.`);
  }
  return source;
}

function isAncestor(before, after) {
  if (before === after) return true;
  const result = runGit(['merge-base', '--is-ancestor', before, after]);
  if (result.status === 1) return false;
  requireSuccess(result, 'git merge-base');
  return true;
}

async function publish({ bundle, releaseTag, bundleSha256, verifiedTree, source, sourceRef }) {
  if (!bundle || !releaseTag || !/^[0-9a-f]{64}$/.test(bundleSha256)
    || !sha.test(verifiedTree) || !sha.test(source) || !sourceRef?.startsWith('refs/heads/')) {
    throw new Error('Expected a verified bundle, release tag, package tree and source branch/commit.');
  }
  git('check-ref-format', sourceRef);
  const tagRef = `refs/tags/${releaseTag}`;
  git('check-ref-format', tagRef);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(bundle)) digest.update(chunk);
  if (digest.digest('hex') !== bundleSha256) throw new Error('Verified bundle checksum mismatch.');

  const candidate = fetchCommit(bundle, tagRef);
  const tree = git('rev-parse', '--verify', `${candidate}^{tree}`);
  if (tree !== verifiedTree || packageSource(candidate) !== source) {
    throw new Error('Candidate tree or source provenance does not match the verified build.');
  }

  let commit;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Fetch the advertised ref rather than relying on a stale checkout. The
    // actual fetched commit, not the earlier ls-remote result, is the lease.
    const current = remoteTip() ? fetchCommit('origin', DIST_REF) : '';
    const head = fetchCommit('origin', sourceRef);
    if (!isAncestor(source, head)) {
      throw new Error('Candidate source is no longer on the source branch.');
    }
    if (current) {
      const published = packageSource(current);
      if (isAncestor(source, published)) {
        console.error(`Canary already tracks ${published}; skipping ${source}.`);
        return current;
      }
      if (!isAncestor(published, source)) {
        throw new Error('Candidate and published source histories diverged; refusing to update dist/master.');
      }
    }

    // Keep installable snapshots as root commits, without shipping source or
    // past bundles. Source ordering and the exact ref lease make this safe.
    commit ??= requireSuccess(runGit(['commit-tree', tree, '-m', `FlareBase dist/master (${source})`], {
      ...process.env,
      GIT_AUTHOR_NAME: 'flarebase-ci',
      GIT_AUTHOR_EMAIL: 'flarebase-ci@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'flarebase-ci',
      GIT_COMMITTER_EMAIL: 'flarebase-ci@users.noreply.github.com',
    }), 'git commit-tree');
    const push = runGit(['push', `--force-with-lease=${DIST_REF}:${current}`, 'origin', `${commit}:${DIST_REF}`]);
    if (push.status === 0) return commit;
    if (remoteTip() === current) requireSuccess(push, 'git push');
    console.error('Canary moved during publication; checking the new tip.');
  }
  throw new Error('Canary changed during every publication attempt.');
}

try {
  const [bundle] = process.argv.slice(2);
  const commit = await publish({
    bundle,
    releaseTag: process.env.RELEASE_TAG,
    bundleSha256: process.env.BUNDLE_SHA256,
    verifiedTree: process.env.VERIFIED_PACKAGE_TREE,
    source: process.env.SOURCE_SHA,
    sourceRef: process.env.SOURCE_REF,
  });
  console.log(commit);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
