import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { businessReadme } from './package-release.mjs';

const repository = join(dirname(fileURLToPath(import.meta.url)), '..');

test('published README concatenates the shared and server contracts', () => {
  const readme = businessReadme(repository);
  const sharedAt = readme.indexOf('# @flarebase/shared');
  const serverAt = readme.indexOf('# @flarebase/server');
  const webAt = readme.indexOf('# @flarebase/web');
  assert.ok(sharedAt >= 0);
  assert.ok(serverAt > sharedAt);
  assert.ok(webAt > serverAt);
  assert.match(readme.slice(sharedAt, serverAt), /## 职责/);
  assert.match(readme.slice(serverAt, webAt), /## 职责/);
  assert.match(readme, /# @flarebase\/cli/);
  assert.match(readme, /# @flarebase\/plugin-core/);
  assert.match(readme, /# @flarebase\/dashboard/);
});
