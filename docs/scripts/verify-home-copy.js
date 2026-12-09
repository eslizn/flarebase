/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');

const docsRoot = path.join(__dirname, '..');
const metadata = require(path.join(docsRoot, 'site-metadata.json'));

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function read(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function main() {
  const sdkPlatformCount = metadata.sdkPlatforms.length;
  const oauthProviderCount = metadata.oauthProviderCount;
  const deployModeCount = metadata.deployModes.length;
  const expectedDeployModes = ['Cloudflare Workers', 'workerd (experimental)'];
  const expectedSdkPlatforms = ['Web', 'Node.js', 'React Native'];

  assert(
    JSON.stringify(metadata.sdkPlatforms) === JSON.stringify(expectedSdkPlatforms),
    `site-metadata.json sdkPlatforms must equal: ${expectedSdkPlatforms.join(', ')}`
  );

  assert(
    JSON.stringify(metadata.deployModes) === JSON.stringify(expectedDeployModes),
    `site-metadata.json deployModes must equal: ${expectedDeployModes.join(', ')}`
  );

  const checks = [
    {
      file: path.join(docsRoot, 'src', 'pages', 'index.tsx'),
      snippets: [
        "import siteMetadata from '../../site-metadata.json';",
        "import { getHomeCopy } from '../lib/homeCopy';",
        "siteMetadata.sdkPlatforms.join(' · ')",
        'const deployModeCount = siteMetadata.deployModes.length;',
        'const oauthProviderCount = siteMetadata.oauthProviderCount;',
        'const docsEntryPoints = siteMetadata.docsEntryPoints;',
        'docsEntryPoints.map((entry) => {',
        'siteMetadata.sdkHeadline',
      ],
      forbiddenSnippets: [
        `<h3>Node.js</h3>`,
        `<li>Dev & production</li>`,
        'Isolated DB Blocks',
        'PostgreSQL-backed',
        "db('user', id)",
      ],
    },
    {
      file: path.join(docsRoot, 'src', 'lib', 'homeCopy.ts'),
      snippets: [
        "chooseYourPath: 'Choose Your Path'",
        "onePrimaryDatabase: 'One Primary Database per Deployment'",
        'npm run dev -- --env-file .env.local',
        'npm run flarebase -- deploy --env-file .env.worker',
        "oneWorker: 'One Worker, Three Ways to Run'",
        "localDevelopment: 'Local Development'",
        "cloudflareEdge: 'Cloudflare Edge'",
        "selfHost: 'Self-host with workerd'",
        "sdkHeadline: 'JavaScript and TypeScript SDKs'",
        "chooseYourPath: '选择路径'",
        "locale === 'zh-Hans'",
      ],
    },
    {
      file: path.join(docsRoot, 'docs', 'index.mdx'),
      snippets: [
        metadata.sdkHeadline,
        `OAuth (${oauthProviderCount} providers)`,
        'One primary D1 database per deployment',
        'Lean Core migration guide',
      ],
      forbiddenSnippets: ['Embedded SQLite per Durable Object', 'across Web Push, APNs, and FCM'],
    },
    {
      file: path.join(docsRoot, 'docs', 'getting-started', 'introduction.md'),
      snippets: [
        metadata.sdkHeadline,
        `OAuth (${oauthProviderCount} providers:`,
        `**Cloudflare Workers**`,
        `**Local development**`,
        `**Self-host (experimental)**`,
        'npm run dev -- --env-file .env.local',
      ],
    },
    {
      file: path.join(docsRoot, 'docs', 'authentication', 'overview.mdx'),
      snippets: [
        `${oauthProviderCount} OAuth providers`,
        `and ${oauthProviderCount - 4} more providers`,
        `Social login with ${oauthProviderCount} providers`,
      ],
    },
    {
      file: path.join(docsRoot, 'docs', 'sdks', 'overview.md'),
      snippets: [
        metadata.sdkHeadline,
        '@eslizn/flarebase',
        'npm.pkg.github.com',
      ],
    },
  ];

  for (const { file, snippets, forbiddenSnippets = [] } of checks) {
    const content = read(file);
    for (const snippet of snippets) {
      assert(content.includes(snippet), `${path.relative(docsRoot, file)} must include: ${snippet}`);
    }
    for (const snippet of forbiddenSnippets) {
      assert(!content.includes(snippet), `${path.relative(docsRoot, file)} must not include: ${snippet}`);
    }
  }

  console.log(
    `✅ Home copy verification passed (${sdkPlatformCount} SDK targets, ${oauthProviderCount} OAuth providers, ${deployModeCount} deploy modes)`
  );
}

main();
