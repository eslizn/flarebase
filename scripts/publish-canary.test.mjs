import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./publish-canary.mjs', import.meta.url));
const dist = 'refs/heads/dist/master';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flarebase-canary-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const remote = join(dir, 'origin.git');
  const repo = join(dir, 'source');
  git(dir, 'init', '-q', '--bare', remote);
  git(dir, 'init', '-q', '-b', 'master', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'remote', 'add', 'origin', remote);
  function source(marker) {
    writeFileSync(join(repo, 'source'), marker);
    git(repo, 'add', 'source');
    git(repo, 'commit', '-qm', marker);
    return git(repo, 'rev-parse', 'HEAD');
  }
  const a = source('a');
  const b = source('b');
  const c = source('c');
  git(repo, 'push', '-q', 'origin', 'master');

  function bundle(marker, sourceCommit) {
    const pkg = join(dir, `package-${marker}`);
    git(dir, 'init', '-q', pkg);
    writeFileSync(join(pkg, 'build-info.json'), JSON.stringify({ sourceCommit }));
    writeFileSync(join(pkg, 'payload'), marker);
    git(pkg, 'add', '.');
    git(pkg, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', marker);
    git(pkg, 'tag', 'v1');
    const path = join(dir, `${marker}.bundle`);
    git(pkg, 'bundle', 'create', path, 'refs/tags/v1');
    return {
      path,
      env: {
        RELEASE_TAG: 'v1',
        BUNDLE_SHA256: createHash('sha256').update(readFileSync(path)).digest('hex'),
        VERIFIED_PACKAGE_TREE: git(pkg, 'rev-parse', 'HEAD^{tree}'),
        SOURCE_SHA: sourceCommit,
        SOURCE_REF: 'refs/heads/master',
      },
    };
  }

  function run(candidate, overrides = {}) {
    return spawnSync(process.execPath, [script, candidate.path], {
      cwd: repo,
      env: { ...process.env, ...candidate.env, ...overrides },
      encoding: 'utf8',
    });
  }
  function publish(candidate, overrides) {
    const result = run(candidate, overrides);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), git(remote, 'rev-parse', dist));
    return result;
  }
  function published() {
    return JSON.parse(git(remote, 'show', `${dist}:build-info.json`)).sourceCommit;
  }
  function race(candidate) {
    git(remote, 'fetch', candidate.path, 'refs/tags/v1');
    const tip = git(remote, 'rev-parse', 'FETCH_HEAD');
    // Advance the remote after it has advertised the old tip to git push.
    writeFileSync(join(repo, '.git/hooks/pre-push'), `#!/bin/sh
set -eu
rm -- "$0"
git --git-dir="$CANARY_TEST_REMOTE" update-ref ${dist} "$CANARY_TEST_TIP"
`, { mode: 0o700 });
    return { CANARY_TEST_REMOTE: remote, CANARY_TEST_TIP: tip };
  }
  return { remote, repo, a, b, c, bundle, run, publish, published, race, source };
}

test('publishes behind master, but never republishes the same or an older source', (t) => {
  const f = fixture(t);
  const a = f.bundle('a', f.a);
  const b = f.bundle('b', f.b);
  f.publish(a);
  assert.equal(f.published(), f.a);
  const tip = f.publish(b).stdout;
  assert.equal(f.published(), f.b); // c has not been verified by the caller
  assert.equal(f.publish(a).stdout, tip);
  assert.equal(f.publish(f.bundle('b-rebuilt', f.b)).stdout, tip);
  assert.equal(git(f.remote, 'show', `${dist}:payload`), 'b');
  assert.equal(git(f.remote, 'rev-list', '--count', dist), '1');
});

test('a lease conflict skips an older candidate or retries a newer candidate', (t) => {
  const f = fixture(t);
  const a = f.bundle('a', f.a);
  const b = f.bundle('b', f.b);
  const c = f.bundle('c', f.c);
  const first = f.publish(a).stdout.trim();
  const stale = f.publish(b, f.race(c));
  assert.match(stale.stderr, /Canary moved during publication/);
  assert.equal(f.published(), f.c);

  // Reset the isolated fixture so we can test the opposite arrival order.
  git(f.remote, 'update-ref', dist, first);
  const latest = f.publish(c, f.race(b));
  assert.match(latest.stderr, /Canary moved during publication/);
  assert.equal(f.published(), f.c);
});

test('compares against a verified source the old checkout did not have', (t) => {
  const f = fixture(t);
  const a = f.bundle('a', f.a);
  f.publish(a);
  const oldCheckout = join(f.repo, '..', 'old-checkout');
  git(f.repo, 'clone', '--single-branch', '-q', '-b', 'master', f.remote, oldCheckout);
  const newerSource = f.source('newer');
  const newer = f.bundle('newer', newerSource);
  git(f.repo, 'push', '-q', 'origin', 'master');
  const tip = f.publish(newer).stdout;
  assert.throws(() => git(oldCheckout, 'cat-file', '-t', newerSource));
  const delayed = spawnSync(process.execPath, [script, a.path], {
    cwd: oldCheckout, env: { ...process.env, ...a.env }, encoding: 'utf8',
  });
  assert.equal(delayed.status, 0, delayed.stderr);
  assert.equal(delayed.stdout, tip);
  assert.equal(f.published(), newerSource);
});

test('fails closed for tampered or misattributed packages and rewritten source history', (t) => {
  const f = fixture(t);
  const a = f.bundle('a', f.a);
  const b = f.bundle('b', f.b);
  f.publish(b);
  for (const [env, reason] of [
    [{ BUNDLE_SHA256: '0'.repeat(64) }, /checksum mismatch/],
    [{ VERIFIED_PACKAGE_TREE: b.env.VERIFIED_PACKAGE_TREE }, /tree or source/],
    [{ SOURCE_SHA: f.b }, /tree or source/],
  ]) {
    const failure = f.run(a, env);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, reason);
    assert.equal(f.published(), f.b);
  }
  git(f.repo, 'reset', '--hard', f.a);
  const rewritten = f.source('rewritten');
  git(f.repo, 'push', '--force', 'origin', 'master');
  const offBranch = f.run(b);
  assert.equal(offBranch.status, 1);
  assert.match(offBranch.stderr, /no longer on the source branch/);
  const diverged = f.run(f.bundle('rewritten', rewritten));
  assert.equal(diverged.status, 1);
  assert.match(diverged.stderr, /source histories diverged/);
  assert.equal(f.published(), f.b);
});
