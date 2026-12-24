import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SDK_PACKAGES = [
  '@flarebase/core',
  '@flarebase/web',
  '@flarebase/admin',
  '@flarebase/ssr',
  '@flarebase/auth-ui-react',
  '@flarebase/react-native',
];

const ROOT_TOOLCHAIN_EXACT = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'scripts/build-workspace.mjs',
  '.node-version',
]);

const PASSIVE_EXACT = new Set([
  'CHANGELOG.md',
  'LICENSE',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
  'CONTEXT.md',
  'README.md',
  'AGENTS.md',
  '.prettierrc',
  '.gitignore',
  '.gitattributes',
  '.gitleaksignore',
  '.semgrepignore',
  '.env.example',
  '.github/pull_request_template.md',
  '.github/dependabot.yml',
  '.github/workflows/dependency-audit.yml',
]);

const PASSIVE_PREFIXES = [
  '.github/ISSUE_TEMPLATE/',
  '.github/assets/',
  '.github/codeql/',
  'specs/',
  'examples/',
];

const CI_SCRIPT_EXACT = new Set([
  'scripts/ci-plan.mjs',
  'scripts/ci-plan.test.mjs',
  'scripts/security-audit.mjs',
  'scripts/security-audit.test.mjs',
  'scripts/package-release.test.mjs',
  '.github/workflows/flarebase.yml',
]);

const PACKAGING_HEAVY_EXACT = new Set([
  'scripts/smoke-primary-dev.mjs',
  'scripts/smoke-workerd-release.mjs',
  'scripts/measure-primary-load.mjs',
]);

function normalizePath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function isRootToolchainFile(filePath) {
  return ROOT_TOOLCHAIN_EXACT.has(filePath) || filePath.startsWith('.github/actions/');
}

function isPassiveMetaFile(filePath) {
  return PASSIVE_EXACT.has(filePath) || PASSIVE_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

function isCiScriptFile(filePath) {
  return CI_SCRIPT_EXACT.has(filePath);
}

function isServerIntegrationTest(filePath) {
  return /^packages\/server\/test\/integration\/.+\.test\.ts$/.test(filePath) && !/\/sdk-[^/]+\.test\.ts$/.test(filePath);
}

function isServerIntegrationHarness(filePath) {
  return (
    filePath === 'packages/server/vitest.integration.config.ts' ||
    filePath === 'packages/server/wrangler.test.toml' ||
    filePath === 'packages/server/scripts/run-integration-shards.sh' ||
    (filePath.startsWith('packages/server/test/integration/') &&
      !filePath.endsWith('.test.ts') &&
      filePath !== 'packages/server/test/integration/generated/smoke-skip-report.json' &&
      !filePath.startsWith('packages/server/test/integration/__snapshots__/'))
  );
}

const OPENAPI_INTEGRATION_TEST = 'packages/server/test/integration/openapi-spec.test.ts';

function isServerOpenApiInput(filePath) {
  return filePath === 'packages/server/openapi.json' || filePath === 'packages/server/src/lib/openapi.ts';
}

// These modules assemble the live document even when the committed JSON itself is unchanged.
function affectsRuntimeOpenApi(filePath) {
  return (
    isServerOpenApiInput(filePath) ||
    filePath.startsWith('packages/server/src/routes/') ||
    filePath === 'packages/server/src/index.ts' ||
    filePath === 'packages/server/src/lib/schemas.ts' ||
    filePath === 'packages/server/src/lib/route-domains.ts'
  );
}

function isServerSdkContract(filePath) {
  return (
    isServerOpenApiInput(filePath) ||
    /^packages\/server\/test\/integration\/sdk-[^/]+\.test\.ts$/.test(filePath) ||
    filePath === OPENAPI_INTEGRATION_TEST
  );
}

const SERVER_FULL_INTEGRATION_EXACT = new Set([
  'packages/server/src/index.ts',
  'packages/server/src/lib/service-key.ts',
  'packages/server/src/lib/jwt.ts',
  'packages/server/src/lib/d1-handler.ts',
  'packages/server/src/lib/validation.ts',
  'packages/server/src/lib/rules.ts',
]);

function isServerFullIntegrationSource(filePath) {
  if (!filePath.startsWith('packages/server/src/') || filePath.startsWith('packages/server/src/__tests__/')) {
    return false;
  }
  return (
    SERVER_FULL_INTEGRATION_EXACT.has(filePath) ||
    filePath.startsWith('packages/server/src/middleware/') ||
    filePath.startsWith('packages/server/src/lib/cloudflare/') ||
    filePath.startsWith('packages/server/src/lib/runtime-') ||
    filePath.startsWith('packages/server/src/lib/auth-')
  );
}

function serverDomainIntegrationTargets(filePath) {
  if (!filePath.startsWith('packages/server/src/') || filePath.startsWith('packages/server/src/__tests__/')) {
    return [];
  }
  if (filePath === 'packages/server/src/lib/openapi.ts') {
    return ['test/integration/openapi-spec.test.ts'];
  }
  if (
    filePath === 'packages/server/src/routes/admin.ts' ||
    filePath.startsWith('packages/server/src/routes/admin/')
  ) {
    return ['test/integration/admin.test.ts'];
  }
  if (
    filePath === 'packages/server/src/routes/auth.ts' ||
    filePath.startsWith('packages/server/src/routes/auth/')
  ) {
    return ['test/integration/auth-session.test.ts', 'test/integration/auth-email-otp.test.ts'];
  }
  if (
    filePath === 'packages/server/src/routes/oauth.ts' ||
    filePath.startsWith('packages/server/src/routes/oauth/')
  ) {
    return ['test/integration/auth-oauth.test.ts'];
  }
  if (
    filePath === 'packages/server/src/routes/storage.ts' ||
    filePath.startsWith('packages/server/src/routes/storage/')
  ) {
    return ['test/integration/storage.test.ts'];
  }
  if (filePath === 'packages/server/src/routes/push.ts' || filePath.startsWith('packages/server/src/lib/push-')) {
    return ['test/integration/push.test.ts'];
  }
  if (
    filePath === 'packages/server/src/routes/analytics-api.ts' ||
    filePath === 'packages/server/src/durable-objects/logs-do.ts' ||
    filePath === 'packages/server/src/lib/log-writer.ts'
  ) {
    return ['test/integration/analytics.test.ts'];
  }
  if (filePath.startsWith('packages/server/src/durable-objects/room')) {
    return ['test/integration/room.test.ts', 'test/integration/room-members.test.ts'];
  }
  if (filePath === 'packages/server/src/durable-objects/database-live-do.ts') {
    return ['test/integration/database-live.test.ts'];
  }
  if (
    filePath === 'packages/server/src/routes/functions.ts' ||
    filePath === 'packages/server/src/lib/functions.ts' ||
    filePath.startsWith('packages/server/src/lib/functions/')
  ) {
    return ['test/integration/functions.test.ts', 'test/integration/functions-routing.test.ts'];
  }
  return ['test/integration/openapi-spec.test.ts', 'test/integration/security.test.ts'];
}

const MOCK_FCM_SCRIPTS = new Set([
  'scripts/mock-fcm-server.ts',
  'scripts/start-mock-fcm-server.sh',
  'scripts/wait-for-mock-fcm-server.sh',
]);

function isSdkFile(filePath) {
  return (
    filePath.startsWith('packages/sdk/') ||
    filePath.startsWith('tools/sdk-codegen/') ||
    filePath.startsWith('tools/smoke-gen/') ||
    filePath === 'scripts/sdk-role-contracts.mjs'
  );
}

function isPackagingFile(filePath) {
  return (
    filePath === 'scripts/package-release.mjs' ||
    (filePath.startsWith('scripts/smoke-') && filePath.endsWith('.mjs')) ||
    PACKAGING_HEAVY_EXACT.has(filePath) ||
    filePath === 'scripts/run-with-services.mjs' ||
    filePath === 'scripts/start-test-server.sh' ||
    filePath === 'scripts/wait-for-test-server.sh' ||
    filePath === 'scripts/ci-utils.mjs'
  );
}

function sanitizeSingleLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function computeCiPlan(options = {}) {
  const {
    eventName = '',
    ref = '',
    defaultBranch = 'master',
    publish = false,
    fullCiInput = false,
    commitMessages = '',
    prLabels = [],
    changedFiles = [],
    existingFiles = () => true,
    diffAvailable = true,
  } = options;

  const fileExists =
    typeof existingFiles === 'function'
      ? existingFiles
      : existingFiles instanceof Set
        ? (p) => existingFiles.has(p)
        : () => true;

  const files = [...new Set((changedFiles || []).map(normalizePath).filter(Boolean))];
  const isDefaultBranch = ref === `refs/heads/${defaultBranch}`;
  const isPublishRelease = eventName === 'workflow_dispatch' && publish === true;

  let fullReason = '';
  if (isPublishRelease) {
    fullReason = 'release publication requested';
  } else if (eventName === 'workflow_dispatch' && fullCiInput === true) {
    fullReason = 'manual full CI dispatch';
  } else if (/\[(full-ci|ci-full)\]/i.test(String(commitMessages))) {
    fullReason = 'commit message requested [full-ci]';
  } else if ((prLabels || []).some((label) => String(label).toLowerCase() === 'full-ci')) {
    fullReason = 'PR label full-ci';
  } else if (!diffAvailable) {
    fullReason = 'base diff unavailable (fallback to full CI)';
  } else if (files.some(isRootToolchainFile)) {
    fullReason = 'root dependency/toolchain files changed';
  }

  if (fullReason) {
    return {
      mode: 'full',
      reason: sanitizeSingleLine(fullReason),
      run_unit: true,
      unit_scope: 'all',
      unit_filters: [],
      run_sdk_unit: true,
      run_integration_full: true,
      run_integration_targeted: false,
      integration_files: [],
      run_sdk_e2e: true,
      run_dashboard_e2e: true,
      run_release_smoke: true,
      release_smoke_full: true,
      should_publish: Boolean(isDefaultBranch && (isPublishRelease || eventName === 'push')),
    };
  }

  let ciScripts = false;
  let eslintConfig = false;
  let shared = false;
  let sharedRuntime = false;
  let server = false;
  let serverIntegrationHarness = false;
  let serverSdkContract = false;
  let cli = false;
  let dashboard = false;
  let sdk = false;
  let sdkCore = false;
  let sdkPackaged = false;
  let packaging = false;
  let packagingHeavy = false;
  let mockFcm = false;
  let serviceRunner = false;
  let unknownCode = false;
  const integrationFileSet = new Set();

  for (const filePath of files) {
    let matched = false;

    if (isPassiveMetaFile(filePath)) {
      matched = true;
    }
    if (isCiScriptFile(filePath)) {
      ciScripts = true;
      matched = true;
    }
    if (filePath === 'eslint.config.js') {
      eslintConfig = true;
      matched = true;
    }
    if (filePath.startsWith('packages/shared/') || filePath.startsWith('packages/plugins/')) {
      shared = true;
      matched = true;
      if (filePath.startsWith('packages/shared/src/')) {
        sharedRuntime = true;
      }
    }
    if (filePath.startsWith('packages/server/')) {
      server = true;
      matched = true;
      if (isServerIntegrationTest(filePath) && fileExists(filePath)) {
        integrationFileSet.add(filePath.slice('packages/server/'.length));
      }
      if (affectsRuntimeOpenApi(filePath) && fileExists(OPENAPI_INTEGRATION_TEST)) {
        integrationFileSet.add(OPENAPI_INTEGRATION_TEST.slice('packages/server/'.length));
      }
      if (isServerFullIntegrationSource(filePath)) {
        serverIntegrationHarness = true;
      } else {
        for (const target of serverDomainIntegrationTargets(filePath)) {
          if (fileExists(`packages/server/${target}`)) {
            integrationFileSet.add(target);
          }
        }
      }
      if (isServerIntegrationHarness(filePath)) {
        serverIntegrationHarness = true;
      }
      if (isServerSdkContract(filePath)) {
        serverSdkContract = true;
      }
    }
    if (filePath.startsWith('packages/cli/')) {
      cli = true;
      matched = true;
    }
    if (filePath.startsWith('apps/dashboard/')) {
      dashboard = true;
      matched = true;
    }
    if (isSdkFile(filePath)) {
      sdk = true;
      matched = true;
      if (filePath.startsWith('packages/sdk/core/')) {
        sdkCore = true;
      }
      if (filePath.startsWith('packages/sdk/')) {
        sdkPackaged = true;
      }
    }
    if (isPackagingFile(filePath)) {
      packaging = true;
      matched = true;
      if (PACKAGING_HEAVY_EXACT.has(filePath)) {
        packagingHeavy = true;
      }
      if (filePath === 'scripts/run-with-services.mjs') {
        serviceRunner = true;
      }
    }
    if (MOCK_FCM_SCRIPTS.has(filePath)) {
      mockFcm = true;
      matched = true;
    }

    if (!matched) {
      unknownCode = true;
    }
  }

  let run_unit = false;
  let unit_scope = 'scripts-only';
  let unit_filters;
  let run_sdk_unit = false;

  if (shared || eslintConfig || unknownCode) {
    run_unit = true;
    unit_scope = 'all';
    unit_filters = [];
    run_sdk_unit = true;
  } else {
    const filterSet = new Set();
    if (server || sdkCore) {
      filterSet.add('@flarebase/server');
    }
    if (cli) {
      filterSet.add('@flarebase/cli');
    }
    if (dashboard) {
      filterSet.add('@flarebase/dashboard');
    }
    if (sdk) {
      for (const pkg of SDK_PACKAGES) {
        filterSet.add(pkg);
      }
      run_sdk_unit = true;
    }
    unit_filters = [...filterSet];
    if (unit_filters.length > 0) {
      run_unit = true;
      unit_scope = 'targeted';
    } else if (ciScripts) {
      run_unit = true;
      unit_scope = 'scripts-only';
      run_sdk_unit = false;
    }
  }

  const integrationList = [...integrationFileSet].sort();
  let run_integration_full = false;
  let run_integration_targeted = false;
  let integration_files = [];

  if (sharedRuntime || serverIntegrationHarness || integrationList.length > 8) {
    run_integration_full = true;
  } else if (integrationList.length > 0) {
    run_integration_targeted = true;
    integration_files = integrationList;
  }

  const run_sdk_e2e = Boolean(sdk || serverSdkContract || mockFcm || serviceRunner);
  const run_dashboard_e2e = Boolean(dashboard || serviceRunner);
  // The workerd template is a smoke input, not part of the published package.
  const workerdTemplate = files.some((file) => file.startsWith('examples/workerd-self-host/') && !file.endsWith('.md'));
  const packageSmoke = Boolean(shared || server || cli || dashboard || sdkPackaged || packaging || unknownCode);
  const run_release_smoke = packageSmoke || workerdTemplate;
  const release_smoke_full = packagingHeavy || workerdTemplate;
  const should_publish = Boolean(isDefaultBranch && eventName === 'push' && packageSmoke);

  const selectedParts = [];
  if (run_unit) {
    selectedParts.push(
      unit_scope === 'targeted' ? `unit(${unit_filters.join(', ')})` : `unit(${unit_scope})`
    );
  }
  if (run_integration_full) {
    selectedParts.push('integration(full)');
  } else if (run_integration_targeted) {
    selectedParts.push(`integration-targeted(${integration_files.length})`);
  }
  if (run_sdk_e2e) selectedParts.push('sdk-e2e');
  if (run_dashboard_e2e) selectedParts.push('dashboard-e2e');
  if (run_release_smoke) {
    selectedParts.push(release_smoke_full ? 'release-smoke(full)' : 'release-smoke(core)');
  }
  if (should_publish) selectedParts.push('publish-package');

  const reason =
    selectedParts.length > 0
      ? `path-aware smart CI: ${selectedParts.join(', ')}`
      : 'no code or verified doc changes detected';

  return {
    mode: 'smart',
    reason: sanitizeSingleLine(reason),
    run_unit,
    unit_scope,
    unit_filters,
    run_sdk_unit,
    run_integration_full,
    run_integration_targeted,
    integration_files,
    run_sdk_e2e,
    run_dashboard_e2e,
    run_release_smoke,
    release_smoke_full,
    should_publish,
  };
}

export function formatSummary(plan, changedFiles = []) {
  const lines = [
    '### CI Execution Plan',
    '',
    `- **Mode**: \`${plan.mode}\` — ${plan.reason}`,
    `- **Changed files analyzed**: ${changedFiles.length}`,
    '',
    '| Job / Check | Enabled | Details |',
    '| --- | --- | --- |',
    `| \`unit\` | ${plan.run_unit ? 'yes' : 'no'} | scope=\`${plan.unit_scope}\`${plan.unit_filters.length ? `, filters=\`${plan.unit_filters.join(' ')}\`` : ''}, sdk-unit=\`${plan.run_sdk_unit}\` |`,
    `| \`integration\` (8 shards) | ${plan.run_integration_full ? 'yes' : 'no'} | ${plan.run_integration_full ? 'full 8-shard suite' : 'skipped'} |`,
    `| \`integration-targeted\` | ${plan.run_integration_targeted ? 'yes' : 'no'} | ${plan.integration_files.length ? plan.integration_files.map((f) => `\`${f}\``).join(', ') : 'none'} |`,
    `| \`sdk-e2e\` | ${plan.run_sdk_e2e ? 'yes' : 'no'} | ${plan.run_sdk_e2e ? 'SDK & codegen verification' : 'skipped'} |`,
    `| \`dashboard-e2e\` | ${plan.run_dashboard_e2e ? 'yes' : 'no'} | ${plan.run_dashboard_e2e ? 'Playwright + live Worker' : 'skipped'} |`,
    `| \`release-smoke\` | ${plan.run_release_smoke ? 'yes' : 'no'} | ${plan.run_release_smoke ? (plan.release_smoke_full ? 'core + --load + --workerd' : 'core tarball smoke') : 'skipped'} |`,
    `| \`publish-package\` | ${plan.should_publish ? 'yes' : 'no'} | ${plan.should_publish ? 'publish @eslizn/flarebase' : 'skipped'} |`,
  ];

  if (changedFiles.length > 0 && changedFiles.length <= 30) {
    lines.push('', '<details><summary>Changed files</summary>', '');
    for (const filePath of changedFiles) {
      lines.push(`- \`${filePath}\``);
    }
    lines.push('', '</details>');
  }

  return `${lines.join('\n')}\n`;
}

function runGit(repoRoot, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function hasCommit(repoRoot, sha) {
  if (!sha || /^0+$/.test(sha)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function resolveGitInputs(repoRoot, env) {
  const eventName = env.GITHUB_EVENT_NAME || '';
  const sha = env.GITHUB_SHA || 'HEAD';
  const publish = env.INPUT_PUBLISH === 'true';
  const fullCiInput = env.INPUT_FULL_CI === 'true';

  if (eventName === 'workflow_dispatch' && (publish || fullCiInput)) {
    return { changedFiles: [], commitMessages: '', diffAvailable: true };
  }

  try {
    if (eventName === 'pull_request') {
      const baseSha = env.PR_BASE_SHA || '';
      const headSha = env.PR_HEAD_SHA || '';
      if (!hasCommit(repoRoot, baseSha) || !hasCommit(repoRoot, headSha)) {
        return { changedFiles: [], commitMessages: `${env.PR_TITLE || ''}\n${env.PR_BODY || ''}`, diffAvailable: false };
      }
      const changedFiles = runGit(repoRoot, ['diff', '--name-only', `${baseSha}...${headSha}`])
        .split(/\r?\n/)
        .filter(Boolean);
      const commits = runGit(repoRoot, ['log', '--format=%B', `${baseSha}..${headSha}`]);
      const commitMessages = [env.PR_TITLE || '', env.PR_BODY || '', commits].filter(Boolean).join('\n');
      return { changedFiles, commitMessages, diffAvailable: true };
    }

    if (eventName === 'push') {
      const beforeSha = env.PUSH_BEFORE || '';
      if (!hasCommit(repoRoot, beforeSha) || !hasCommit(repoRoot, sha)) {
        const msg = hasCommit(repoRoot, sha) ? runGit(repoRoot, ['log', '-1', '--format=%B', sha]) : '';
        return { changedFiles: [], commitMessages: msg, diffAvailable: false };
      }
      const changedFiles = runGit(repoRoot, ['diff', '--name-only', `${beforeSha}..${sha}`])
        .split(/\r?\n/)
        .filter(Boolean);
      const commitMessages = runGit(repoRoot, ['log', '--format=%B', `${beforeSha}..${sha}`]);
      return { changedFiles, commitMessages, diffAvailable: true };
    }

    if (eventName === 'workflow_dispatch') {
      if (!hasCommit(repoRoot, 'HEAD~1') || !hasCommit(repoRoot, 'HEAD')) {
        const msg = hasCommit(repoRoot, 'HEAD') ? runGit(repoRoot, ['log', '-1', '--format=%B', 'HEAD']) : '';
        return { changedFiles: [], commitMessages: msg, diffAvailable: false };
      }
      const changedFiles = runGit(repoRoot, ['diff', '--name-only', 'HEAD~1..HEAD'])
        .split(/\r?\n/)
        .filter(Boolean);
      const commitMessages = runGit(repoRoot, ['log', '-1', '--format=%B', 'HEAD']);
      return { changedFiles, commitMessages, diffAvailable: true };
    }
  } catch {
    return { changedFiles: [], commitMessages: '', diffAvailable: false };
  }

  return { changedFiles: [], commitMessages: '', diffAvailable: false };
}

function writeGithubOutput(outputPath, plan) {
  if (!outputPath) return;
  const serialized = [
    `mode=${plan.mode}`,
    `reason=${sanitizeSingleLine(plan.reason)}`,
    `run_unit=${plan.run_unit}`,
    `unit_scope=${plan.unit_scope}`,
    `unit_filters=${JSON.stringify(plan.unit_filters)}`,
    `run_sdk_unit=${plan.run_sdk_unit}`,
    `run_integration_full=${plan.run_integration_full}`,
    `run_integration_targeted=${plan.run_integration_targeted}`,
    `integration_files=${JSON.stringify(plan.integration_files)}`,
    `run_sdk_e2e=${plan.run_sdk_e2e}`,
    `run_dashboard_e2e=${plan.run_dashboard_e2e}`,
    `run_release_smoke=${plan.run_release_smoke}`,
    `release_smoke_full=${plan.release_smoke_full}`,
    `should_publish=${plan.should_publish}`,
  ].join('\n');
  appendFileSync(outputPath, `${serialized}\n`);
}

function main() {
  const repoRoot = resolve(process.cwd());
  const env = process.env;
  let prLabels = [];
  if (env.PR_LABELS_JSON) {
    try {
      const parsed = JSON.parse(env.PR_LABELS_JSON);
      if (Array.isArray(parsed)) prLabels = parsed;
    } catch {
      prLabels = [];
    }
  }

  const { changedFiles, commitMessages, diffAvailable } = resolveGitInputs(repoRoot, env);

  const plan = computeCiPlan({
    eventName: env.GITHUB_EVENT_NAME || '',
    ref: env.GITHUB_REF || '',
    defaultBranch: env.DEFAULT_BRANCH || 'master',
    publish: env.INPUT_PUBLISH === 'true',
    fullCiInput: env.INPUT_FULL_CI === 'true',
    commitMessages,
    prLabels,
    changedFiles,
    existingFiles: (relPath) => existsSync(resolve(repoRoot, relPath)),
    diffAvailable,
  });

  writeGithubOutput(env.GITHUB_OUTPUT, plan);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, formatSummary(plan, changedFiles));
  }
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
