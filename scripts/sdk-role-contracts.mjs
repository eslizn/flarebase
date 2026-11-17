#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);
const catalogPath = path.join(repoRoot, 'packages/sdk/contracts/role-contracts.json');

const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

const discovery = {
  admin: [
    { sdk: 'js', sources: ['packages/sdk/js/packages/admin/test/e2e/admin.e2e.test.ts'] }
  ],
  core: [
    { sdk: 'js', sources: ['packages/sdk/js/packages/core/test/e2e/core.e2e.test.ts'] }
  ],
  client: [
    { sdk: 'js', sources: ['packages/sdk/js/packages/web/test/e2e/web.e2e.test.ts'] },
    { sdk: 'react-native', sources: ['packages/sdk/react-native/test/e2e/rn.e2e.test.ts'] }
  ],
  'client-auth-verify': [
    { sdk: 'js', sources: ['packages/sdk/js/test/web.e2e.test.ts'] },
    { sdk: 'react-native', sources: ['packages/sdk/react-native/test/e2e/rn.e2e.test.ts'] }
  ],
  realtime: [
    { sdk: 'js', sources: ['packages/sdk/js/packages/web/test/unit/web.unit.test.ts'] }
  ]
};

function relExists(relPath) {
  return fs.existsSync(path.join(repoRoot, relPath));
}

function discoverRoleTargets(role) {
  return (discovery[role] ?? [])
    .filter(entry => entry.sources.every(relExists))
    .map(entry => entry.sdk)
    .sort();
}

function getCatalogTargets(role) {
  return (catalog.roles?.[role]?.targets ?? []).map(target => target.sdk).sort();
}

function verifyRole(role) {
  const declared = catalog.roles?.[role];
  if (!declared) {
    throw new Error(`Unknown role '${role}' in catalog.`);
  }

  const discoveredTargets = discoverRoleTargets(role);
  const catalogTargets = getCatalogTargets(role);

  if (JSON.stringify(discoveredTargets) !== JSON.stringify(catalogTargets)) {
    throw new Error(
      [
        `Role '${role}' target drift detected.`,
        `  discovered: ${discoveredTargets.join(', ') || '(none)'}`,
        `  catalog:    ${catalogTargets.join(', ') || '(none)'}`
      ].join('\n')
    );
  }

  for (const target of declared.targets) {
    for (const source of target.sources) {
      if (!relExists(source)) {
        throw new Error(`Role '${role}' target '${target.sdk}' references missing source '${source}'.`);
      }
    }
  }
}

function printSummary() {
  for (const [role, spec] of Object.entries(catalog.roles)) {
    const targets = spec.targets.map(target => `${target.sdk}:${target.mode}`).join(', ');
    console.log(`${role}: ${targets}`);
  }
}

const [, , command = 'verify', roleArg] = process.argv;

if (command === 'summary') {
  printSummary();
  process.exit(0);
}

if (command === 'verify' && roleArg) {
  verifyRole(roleArg);
  console.log(`verified role '${roleArg}'`);
  process.exit(0);
}

if (command === 'verify') {
  for (const role of Object.keys(catalog.roles)) {
    verifyRole(role);
  }
  printSummary();
  process.exit(0);
}

console.error(`Unknown command '${command}'. Use 'verify' or 'summary'.`);
process.exit(1);
