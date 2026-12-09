/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');

const docsRoot = path.join(__dirname, '..');
const workspaceRoot = path.join(docsRoot, '..');
const docsDir = path.join(docsRoot, 'docs');
const configPath = path.join(docsRoot, 'docusaurus.config.ts');
const readmePath = path.join(workspaceRoot, 'README.md');

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function read(filePath) {
  return fs.readFileSync(filePath, 'utf-8');
}

function walkMarkdownFiles(dir, files = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(fullPath, files);
      continue;
    }
    if (entry.name.endsWith('.md') || entry.name.endsWith('.mdx')) {
      files.push(fullPath);
    }
  }
  return files;
}

function verifyLocales() {
  const config = read(configPath);
  assert(config.includes("defaultLocale: 'en'"), 'defaultLocale must be en');
  assert(config.includes("locales: ['en', 'zh-Hans']"), "locales must match the current Docusaurus config");
  assert(config.includes("type: 'localeDropdown'"), 'navbar must include the locale dropdown');
  assert(config.includes("language: ['en', 'zh']"), 'local search must index English and Chinese');
}

function verifySdkTabs() {
  const files = walkMarkdownFiles(docsDir);
  const supportedValues = new Set(['js', 'ts', 'web', 'rn', 'react-native', 'client', 'admin']);
  let tabBlockCount = 0;
  for (const file of files) {
    const content = read(file);
    const blocks = content.match(/<Tabs groupId="(?:sdk-language|push-platform)">([\s\S]*?)<\/Tabs>/g) || [];
    for (const block of blocks) {
      tabBlockCount += 1;
      const rel = path.relative(docsRoot, file);
      const values = [...block.matchAll(/<TabItem[^>]*value="([^"]+)"/g)].map((match) => match[1]);
      const labels = [...block.matchAll(/<TabItem[^>]*label="([^"]+)"/g)].map((match) => match[1]);
      assert(values.length >= 2, `${rel} tab block must include at least two alternatives`);
      assert(values.every((value) => supportedValues.has(value)), `${rel} tab block includes an unsupported SDK`);
      assert(block.includes(' default'), `${rel} tab block must declare a default tab`);
      assert(new Set(labels).size === values.length, `${rel} tab block must label each alternative uniquely`);
    }
  }

  assert(tabBlockCount > 0, 'No SDK tab blocks found');
}

function verifyPrimaryDatabaseDocs(baseDir) {
  const database = read(path.join(baseDir, 'api', 'database.md'));
  const live = read(path.join(baseDir, 'api', 'database-subscriptions.md'));
  for (const path of ['/api/db/tables/:name', '/api/db/tables/:name?upsert=true',
    '/api/db/tables/:name/batch-by-filter', '/api/db/tables/:name/count',
    '/api/db/tables/:name/search']) {
    assert(database.includes(path), `database API docs must include ${path}`);
  }
  assert(live.includes('dblive:posts') && live.includes('dblive:$broadcast:news'),
    'Live API docs must distinguish flat table and custom channels');
  for (const filePath of walkMarkdownFiles(baseDir)) {
    const content = read(filePath);
    const rel = path.relative(baseDir, filePath);
    assert(!/\b(?:client|admin)\.db\(/.test(content), `${rel} must use flat table SDK references`);
    assert(!/^\s*databases\s*:/m.test(content), `${rel} must configure database.tables`);
  }
}

function verifyStorageDocs(baseDir) {
  const signedUrlPath = path.join(baseDir, 'storage', 'signed-urls.md');
  const multipartPath = path.join(baseDir, 'storage', 'multipart.md');

  const signed = read(signedUrlPath);
  const multipart = read(multipartPath);
  const relSigned = path.relative(workspaceRoot, signedUrlPath);
  const relMultipart = path.relative(workspaceRoot, multipartPath);

  assert(signed.includes('/api/storage/:bucket/signed-url'), `${relSigned} must include /:bucket/signed-url`);
  assert(signed.includes('/api/storage/:bucket/signed-upload-url'), `${relSigned} must include /:bucket/signed-upload-url`);
  assert(!signed.includes('/api/storage/:bucket/:key/signed-url'), `${relSigned} must not use key-scoped signed-url endpoint`);
  assert(!signed.includes('/api/storage/:bucket/:key/signed-upload-url'), `${relSigned} must not use key-scoped signed-upload-url endpoint`);

  assert(multipart.includes('/api/storage/:bucket/uploads/:uploadId/parts?key='), `${relMultipart} must document resume parts endpoint`);
  assert(!multipart.includes('Upload resume is not currently supported'), `${relMultipart} must not claim resume is unsupported`);
}

function verifyCliReference(filePath) {
  const content = read(filePath);
  const rel = path.relative(workspaceRoot, filePath);

  assert(content.includes('/api/db'), `${rel} must reference /api/db WebSocket endpoint`);
  assert(!content.includes('/ws'), `${rel} must not reference /ws`);

  assert(content.includes('npm run flarebase -- typegen'), `${rel} must include typegen command`);
  assert(content.includes('npm run flarebase -- logs'), `${rel} must include logs command`);
  assert(content.includes('Deployment data recovery'), `${rel} must document operator-managed recovery`);
  assert(!/flarebase -- (?:backup|export|migrate)\b/.test(content), `${rel} must not advertise removed data commands`);
  assert(!content.includes('npm run flarebase -- generate'), `${rel} must not reference deprecated generate command`);
}

function verifyFunctionDocs(baseDir) {
  const overviewMdPath = path.join(baseDir, 'functions', 'overview.md');
  const overviewMdxPath = path.join(baseDir, 'functions', 'overview.mdx');
  const overviewPath = fs.existsSync(overviewMdxPath) ? overviewMdxPath : overviewMdPath;
  const triggersPath = path.join(baseDir, 'functions', 'triggers.md');

  const overview = read(overviewPath);
  const triggers = read(triggersPath);
  const relOverview = path.relative(workspaceRoot, overviewPath);
  const relTriggers = path.relative(workspaceRoot, triggersPath);

  const legacyPatterns = [
    "trigger: 'db'",
    "trigger: 'http'",
    "trigger: 'schedule'",
    "trigger: 'auth'",
  ];

  for (const p of legacyPatterns) {
    assert(!overview.includes(p), `${relOverview} must use object trigger format, found legacy ${p}`);
    assert(!triggers.includes(p), `${relTriggers} must use object trigger format, found legacy ${p}`);
  }

  assert(overview.includes("trigger: { type: 'db'"), `${relOverview} must include object-form db trigger`);
  assert(overview.includes("trigger: { type: 'http'"), `${relOverview} must include object-form http trigger`);
  assert(overview.includes("trigger: { type: 'schedule'"), `${relOverview} must include object-form schedule trigger`);
  assert(overview.includes("trigger: { type: 'auth'"), `${relOverview} must include object-form auth trigger`);
}

function resolveFirstExistingPath(...relativePaths) {
  for (const relativePath of relativePaths) {
    const fullPath = path.join(...relativePath);
    if (fs.existsSync(fullPath)) {
      return fullPath;
    }
  }

  throw new Error(`Expected one of these docs to exist: ${relativePaths.map((parts) => parts.join('/')).join(', ')}`);
}

function verifyRealtimeDocs(baseDir) {
  const subscriptionsPath = resolveFirstExistingPath(
    [baseDir, 'database', 'subscriptions.md'],
    [baseDir, 'realtime', 'subscriptions.md']
  );
  const filtersPath = resolveFirstExistingPath(
    [baseDir, 'database', 'server-side-filters.md'],
    [baseDir, 'realtime', 'server-side-filters.md']
  );
  const content = read(subscriptionsPath);
  const rel = path.relative(workspaceRoot, subscriptionsPath);

  assert(!content.includes('share a single WebSocket connection'), `${rel} must not claim tabs share one WebSocket connection`);

  const filtersContent = read(filtersPath);
  const relFilters = path.relative(workspaceRoot, filtersPath);
  const documentsJsDefault = filtersContent.includes('use server-side filtering by default')
    || filtersContent.includes('uses server-side filtering automatically');
  const documentsExplicitToggle = filtersContent.includes('{ serverFilter: true }')
    || filtersContent.includes('{ serverFilter: false }');
  assert(
    documentsJsDefault && documentsExplicitToggle,
    `${relFilters} must explain the JavaScript default and include an explicit serverFilter toggle`
  );
}

function verifyNoLegacyTriggerSyntax(baseDir) {
  const legacyPatterns = [
    "trigger: 'db'",
    "trigger: 'http'",
    "trigger: 'schedule'",
    "trigger: 'auth'",
  ];

  const files = walkMarkdownFiles(baseDir);
  for (const filePath of files) {
    const content = read(filePath);
    const rel = path.relative(workspaceRoot, filePath);
    for (const pattern of legacyPatterns) {
      assert(!content.includes(pattern), `${rel} must not include legacy trigger syntax: ${pattern}`);
    }
  }
}

function verifyReadmeDocsLink() {
  const entry = path.join(docsDir, 'index.mdx');
  const relativeEntry = path.relative(workspaceRoot, entry).split(path.sep).join('/');
  const englishReadmePath = path.join(workspaceRoot, 'README.en.md');
  const readme = read(readmePath);
  const englishReadme = read(englishReadmePath);
  assert(fs.existsSync(entry) && readme.includes(`](${relativeEntry})`), 'README must link to the in-repository docs index');
  assert(englishReadme.includes(`](${relativeEntry})`), 'English README must link to the in-repository docs index');
  assert(readme.includes('<a href="README.en.md">English</a>') && englishReadme.includes('<a href="README.md">中文</a>'), 'README language switcher must link both files');
  assert(readme.includes('"wrangler": "4.172.1"') && englishReadme.includes('"wrangler": "4.172.1"'), 'README install examples must pin the current Wrangler peer');
}

function verifyContractSync() {
  const currentCli = path.join(docsDir, 'cli', 'reference.md');

  verifyPrimaryDatabaseDocs(docsDir);
  if (fs.existsSync(currentCli)) {
    verifyCliReference(currentCli);
  }
  verifyStorageDocs(docsDir);
  verifyFunctionDocs(docsDir);
  verifyRealtimeDocs(docsDir);
  verifyNoLegacyTriggerSyntax(docsDir);
}

function main() {
  verifyLocales();
  verifySdkTabs();
  verifyContractSync();
  verifyReadmeDocsLink();
  console.log('✅ M25 verification passed');
}

main();
