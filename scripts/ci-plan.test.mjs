import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCiPlan, formatSummary } from './ci-plan.mjs';

function plan(overrides = {}) {
  return computeCiPlan({
    eventName: 'push',
    ref: 'refs/heads/master',
    defaultBranch: 'master',
    publish: false,
    fullCiInput: false,
    commitMessages: '',
    prLabels: [],
    changedFiles: [],
    diffAvailable: true,
    ...overrides,
  });
}

test('workflow_dispatch publish=true runs full CI and sets should_publish only on default branch', () => {
  const onDefault = plan({
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/master',
    publish: true,
    fullCiInput: false,
    changedFiles: ['README.md'],
  });
  assert.equal(onDefault.mode, 'full');
  assert.equal(onDefault.reason, 'release publication requested');
  assert.equal(onDefault.run_unit, true);
  assert.equal(onDefault.unit_scope, 'all');
  assert.equal(onDefault.run_sdk_unit, true);
  assert.equal(onDefault.run_integration_full, true);
  assert.equal(onDefault.run_integration_targeted, false);
  assert.equal(onDefault.run_sdk_e2e, true);
  assert.equal(onDefault.run_dashboard_e2e, true);
  assert.equal(onDefault.run_release_smoke, true);
  assert.equal(onDefault.release_smoke_full, true);
  assert.equal(onDefault.should_publish, true);

  const onFeature = plan({
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/feature/x',
    publish: true,
  });
  assert.equal(onFeature.mode, 'full');
  assert.equal(onFeature.should_publish, false);
});

test('workflow_dispatch full_ci=true with publish=false runs full CI without publishing', () => {
  const result = plan({
    eventName: 'workflow_dispatch',
    publish: false,
    fullCiInput: true,
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'manual full CI dispatch');
  assert.equal(result.run_integration_full, true);
  assert.equal(result.run_sdk_e2e, true);
  assert.equal(result.run_dashboard_e2e, true);
  assert.equal(result.release_smoke_full, true);
  assert.equal(result.should_publish, false);
});

test('push commit message with [full-ci] or [ci-full] triggers full CI and publishes on master', () => {
  for (const marker of ['feat: thing [full-ci]', 'chore: verify [CI-FULL]']) {
    const result = plan({
      eventName: 'push',
      ref: 'refs/heads/master',
      commitMessages: marker,
      changedFiles: ['README.md'],
    });
    assert.equal(result.mode, 'full');
    assert.equal(result.reason, 'commit message requested [full-ci]');
    assert.equal(result.should_publish, true);
  }
});

test('pull_request with full-ci label triggers full CI without publishing', () => {
  const result = plan({
    eventName: 'pull_request',
    ref: 'refs/pull/42/merge',
    prLabels: ['enhancement', 'Full-CI'],
    changedFiles: ['README.md'],
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'PR label full-ci');
  assert.equal(result.should_publish, false);
});

test('diffAvailable=false falls back to full CI', () => {
  const result = plan({
    eventName: 'push',
    ref: 'refs/heads/master',
    diffAvailable: false,
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'base diff unavailable (fallback to full CI)');
  assert.equal(result.run_integration_full, true);
  assert.equal(result.should_publish, true);
});

test('root dependency and toolchain changes trigger full CI', () => {
  for (const file of ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json', '.node-version', '.github/actions/setup-workspace/action.yml']) {
    const result = plan({ changedFiles: [file] });
    assert.equal(result.mode, 'full', file);
    assert.equal(result.reason, 'root dependency/toolchain files changed', file);
  }
});

test('root README and AGENTS.md are passive and skip build, test, and publish jobs', () => {
  const result = plan({ changedFiles: ['README.md', 'AGENTS.md'] });
  assert.equal(result.mode, 'smart');
  assert.equal(result.run_unit, false);
  assert.equal(result.run_integration_full, false);
  assert.equal(result.run_integration_targeted, false);
  assert.equal(result.run_sdk_e2e, false);
  assert.equal(result.run_dashboard_e2e, false);
  assert.equal(result.run_release_smoke, false);
  assert.equal(result.should_publish, false);
});

test('passive metadata changes like CHANGELOG.md skip all build, test, and publish jobs', () => {
  const result = plan({ changedFiles: ['CHANGELOG.md', 'specs/flarebase/plan.md', '.github/ISSUE_TEMPLATE/bug.yml', '.github/workflows/dependency-audit.yml'] });
  assert.equal(result.mode, 'smart');
  assert.equal(result.run_unit, false);
  assert.equal(result.run_integration_full, false);
  assert.equal(result.run_integration_targeted, false);
  assert.equal(result.run_sdk_e2e, false);
  assert.equal(result.run_dashboard_e2e, false);
  assert.equal(result.run_release_smoke, false);
  assert.equal(result.should_publish, false);
});

test('CI workflow and script changes run scripts-only unit checks without release smoke or publish', () => {
  const result = plan({ changedFiles: ['scripts/ci-plan.mjs', '.github/workflows/flarebase.yml'] });
  assert.equal(result.mode, 'smart');
  assert.equal(result.run_unit, true);
  assert.equal(result.unit_scope, 'scripts-only');
  assert.deepEqual(result.unit_filters, []);
  assert.equal(result.run_sdk_unit, false);
  assert.equal(result.run_release_smoke, false);
  assert.equal(result.should_publish, false);
});

test('eslint.config.js runs full workspace lint and unit tests without release smoke or publish', () => {
  const result = plan({ changedFiles: ['eslint.config.js'] });
  assert.equal(result.mode, 'smart');
  assert.equal(result.run_unit, true);
  assert.equal(result.unit_scope, 'all');
  assert.equal(result.run_sdk_unit, true);
  assert.equal(result.run_release_smoke, false);
  assert.equal(result.should_publish, false);
});

test('packages/server source change runs targeted server unit tests, domain integration tests, and core release smoke, publishing on master push only', () => {
  const onPush = plan({ changedFiles: ['packages/server/src/lib/log-writer.ts'] });
  assert.equal(onPush.mode, 'smart');
  assert.equal(onPush.run_unit, true);
  assert.equal(onPush.unit_scope, 'targeted');
  assert.deepEqual(onPush.unit_filters, ['@flarebase/server']);
  assert.equal(onPush.run_sdk_unit, false);
  assert.equal(onPush.run_integration_full, false);
  assert.equal(onPush.run_integration_targeted, true);
  assert.deepEqual(onPush.integration_files, ['test/integration/analytics.test.ts']);
  assert.equal(onPush.run_sdk_e2e, false);
  assert.equal(onPush.run_dashboard_e2e, false);
  assert.equal(onPush.run_release_smoke, true);
  assert.equal(onPush.release_smoke_full, false);
  assert.equal(onPush.should_publish, true);

  const onPr = plan({
    eventName: 'pull_request',
    ref: 'refs/pull/15/merge',
    changedFiles: ['packages/server/src/lib/log-writer.ts'],
  });
  assert.equal(onPr.should_publish, false);
});

test('packages/server source + integration test triggers integration-targeted on existing files', () => {
  const result = plan({
    changedFiles: [
      'packages/server/src/routes/admin.ts',
      'packages/server/test/integration/admin.test.ts',
      'packages/server/test/integration/actors.test.ts',
    ],
  });
  assert.equal(result.run_integration_full, false);
  assert.equal(result.run_integration_targeted, true);
  assert.deepEqual(result.integration_files, [
    'test/integration/actors.test.ts',
    'test/integration/admin.test.ts',
    'test/integration/openapi-spec.test.ts',
  ]);
});

test('deleted integration test files are omitted from integration_files', () => {
  const existing = new Set(['packages/server/test/integration/admin.test.ts']);
  const result = plan({
    changedFiles: [
      'packages/server/test/integration/deleted-old.test.ts',
    ],
    existingFiles: existing,
  });
  assert.deepEqual(result.integration_files, []);
  assert.equal(result.run_integration_targeted, false);
  assert.equal(result.run_integration_full, false);
});

test('more than 8 integration tests or harness changes promote to run_integration_full', () => {
  const nineFiles = Array.from({ length: 9 }, (_, i) => `packages/server/test/integration/file-${i}.test.ts`);
  const overLimit = plan({ changedFiles: nineFiles });
  assert.equal(overLimit.run_integration_full, true);
  assert.equal(overLimit.run_integration_targeted, false);
  assert.deepEqual(overLimit.integration_files, []);

  for (const harnessFile of [
    'packages/server/test/integration/setup.ts',
    'packages/server/vitest.integration.config.ts',
    'packages/server/wrangler.test.toml',
    'packages/server/scripts/run-integration-shards.sh',
  ]) {
    const result = plan({ changedFiles: [harnessFile] });
    assert.equal(result.run_integration_full, true, harnessFile);
    assert.equal(result.run_integration_targeted, false, harnessFile);
  }
});

test('OpenAPI and sdk-*.test.ts changes trigger sdk-e2e', () => {
  for (const file of ['packages/server/openapi.json', 'packages/server/src/lib/openapi.ts']) {
    const openApi = plan({ changedFiles: [file] });
    assert.equal(openApi.run_sdk_e2e, true, file);
    assert.deepEqual(openApi.integration_files, ['test/integration/openapi-spec.test.ts'], file);
  }

  const sdkInt = plan({ changedFiles: ['packages/server/test/integration/sdk-web.test.ts'] });
  assert.equal(sdkInt.run_sdk_e2e, true);
  assert.equal(sdkInt.run_integration_targeted, false);

  const openApiTest = plan({ changedFiles: ['packages/server/test/integration/openapi-spec.test.ts'] });
  assert.equal(openApiTest.run_sdk_e2e, true);
  assert.equal(openApiTest.run_integration_targeted, true);
  assert.deepEqual(openApiTest.integration_files, ['test/integration/openapi-spec.test.ts']);
});

test('route-only changes compare live contract and run domain or full integration tests', () => {
  const storageResult = plan({ changedFiles: ['packages/server/src/routes/storage.ts'] });
  assert.deepEqual(storageResult.integration_files, [
    'test/integration/openapi-spec.test.ts',
    'test/integration/storage.test.ts',
  ]);
  assert.equal(storageResult.run_integration_full, false);
  assert.equal(storageResult.run_sdk_e2e, false);

  const indexResult = plan({ changedFiles: ['packages/server/src/index.ts'] });
  assert.equal(indexResult.run_integration_full, true);

  for (const file of ['lib/schemas.ts', 'lib/route-domains.ts']) {
    const result = plan({ changedFiles: [`packages/server/src/${file}`] });
    assert.deepEqual(result.integration_files, [
      'test/integration/openapi-spec.test.ts',
      'test/integration/security.test.ts',
    ], file);
    assert.equal(result.run_integration_full, false, file);
    assert.equal(result.run_sdk_e2e, false, file);
  }
});

test('workerd smoke template changes exercise the template without publishing a new framework package', () => {
  for (const name of ['Dockerfile', 'prepare.mjs', 'workerd.json']) {
    const result = plan({ changedFiles: [`examples/workerd-self-host/${name}`] });
    assert.equal(result.run_release_smoke, true, name);
    assert.equal(result.release_smoke_full, true, name);
    assert.equal(result.should_publish, false, name);
  }
  const readme = plan({ changedFiles: ['examples/workerd-self-host/README.md'] });
  assert.equal(readme.run_release_smoke, false);
});

test('the release build entry and full-stack template are verified through the packaging job', () => {
  const build = plan({ changedFiles: ['scripts/build-workspace.mjs'] });
  assert.equal(build.mode, 'full');
  assert.equal(build.run_release_smoke, true);

  for (const file of ['packages/cli/src/templates/fullstack/workspace.mjs', 'scripts/smoke-fullstack-release.mjs']) {
    const result = plan({ changedFiles: [file] });
    assert.equal(result.run_release_smoke, true, file);
  }
});

test('CLI commands and CLI runtime both run CLI unit tests and core release smoke', () => {
  const cmd = plan({ changedFiles: ['packages/cli/src/commands/init.ts'] });
  assert.deepEqual(cmd.unit_filters, ['@flarebase/cli']);
  assert.equal(cmd.run_release_smoke, true);

  const runtime = plan({ changedFiles: ['packages/cli/src/lib/project-runtime.ts'] });
  assert.deepEqual(runtime.unit_filters, ['@flarebase/cli']);
  assert.equal(runtime.run_release_smoke, true);
});

test('dashboard routes trigger @flarebase/dashboard unit, dashboard-e2e, and core release smoke', () => {
  const result = plan({ changedFiles: ['apps/dashboard/src/routes/+page.svelte'] });
  assert.equal(result.unit_scope, 'targeted');
  assert.deepEqual(result.unit_filters, ['@flarebase/dashboard']);
  assert.equal(result.run_dashboard_e2e, true);
  assert.equal(result.run_release_smoke, true);
});

test('packages/sdk/core triggers server + SDK unit filters, sdk-e2e, and release smoke', () => {
  const result = plan({ changedFiles: ['packages/sdk/core/src/index.ts'] });
  assert.equal(result.unit_scope, 'targeted');
  assert.deepEqual(result.unit_filters, [
    '@flarebase/server',
    '@flarebase/core',
    '@flarebase/web',
    '@flarebase/admin',
    '@flarebase/ssr',
    '@flarebase/auth-ui-react',
    '@flarebase/react-native',
  ]);
  assert.equal(result.run_sdk_unit, true);
  assert.equal(result.run_sdk_e2e, true);
  assert.equal(result.run_release_smoke, true);
});

test('packages/shared runtime changes trigger full unit suite, sdk-unit, full integration, and release smoke', () => {
  const result = plan({ changedFiles: ['packages/shared/src/index.ts'] });
  assert.equal(result.unit_scope, 'all');
  assert.equal(result.run_sdk_unit, true);
  assert.equal(result.run_release_smoke, true);
  assert.equal(result.run_integration_full, true);

  const docOnly = plan({ changedFiles: ['packages/shared/README.md'] });
  assert.equal(docOnly.run_integration_full, false);
});

test('run-with-services.mjs triggers sdk-e2e, dashboard-e2e, and release smoke', () => {
  const result = plan({ changedFiles: ['scripts/run-with-services.mjs'] });
  assert.equal(result.run_sdk_e2e, true);
  assert.equal(result.run_dashboard_e2e, true);
  assert.equal(result.run_release_smoke, true);
});

test('heavy packaging smoke scripts enable release_smoke_full', () => {
  for (const script of ['scripts/smoke-primary-dev.mjs', 'scripts/measure-primary-load.mjs']) {
    const result = plan({ changedFiles: [script] });
    assert.equal(result.run_release_smoke, true, script);
    assert.equal(result.release_smoke_full, true, script);
    assert.equal(result.run_unit, false, script);
    assert.equal(result.should_publish, true, script);
  }
});

test('mock FCM helper scripts trigger sdk-e2e without publishing a new package', () => {
  for (const script of [
    'scripts/mock-fcm-server.ts',
    'scripts/start-mock-fcm-server.sh',
    'scripts/wait-for-mock-fcm-server.sh',
  ]) {
    const result = plan({ changedFiles: [script] });
    assert.equal(result.run_sdk_e2e, true, script);
    assert.equal(result.run_release_smoke, false, script);
    assert.equal(result.should_publish, false, script);
  }
});

test('unrecognized code path falls back conservatively to full unit and core release smoke', () => {
  const result = plan({ changedFiles: ['tools/unrecognized-script.js'] });
  assert.equal(result.mode, 'smart');
  assert.equal(result.run_unit, true);
  assert.equal(result.unit_scope, 'all');
  assert.equal(result.run_sdk_unit, true);
  assert.equal(result.run_release_smoke, true);
  assert.equal(result.should_publish, true);

  const summary = formatSummary(result, ['tools/unrecognized-script.js']);
  assert.match(summary, /CI Execution Plan/);
});
