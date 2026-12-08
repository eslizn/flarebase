import type { IndexConfig, MigrationConfig } from '@flarebase/shared';
import { configuredIndexName, generateIndexDDL, type SQLiteIndexState } from './schema.js';
import { identifier } from './record-statements.js';

// Only inspect the leading SQLite ALTER TABLE clause. Never rewrite user SQL.
// The rest of the statement (including defaults and comments) is executed by SQLite.
const token = /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|'(?:''|[^'])*'|[\w$]+|[^\s]/g;
function unquote(word: string) {
  if ('"`\'['.includes(word[0])) {
    const quote = word[0];
    return word.slice(1, -1).replaceAll(quote + quote, quote);
  }
  return word;
}

export function explicitColumnTargets(table: string, migrations: readonly MigrationConfig[]) {
  const targets = new Set<string>();
  for (const { up } of migrations) {
    const words = (up.match(token) ?? []).filter(w => w.trim() && !w.startsWith('--') && !w.startsWith('/*'));
    const keyword = (i: number, name: string) => words[i]?.toUpperCase() === name;
    if (!keyword(0, 'ALTER') || !keyword(1, 'TABLE')) continue;
    let i = 2;
    if (words[i + 1] === '.') {
      if (unquote(words[i]).toLowerCase() !== 'main') continue;
      i += 2;
    }
    if (!words[i] || unquote(words[i++]).toLowerCase() !== table.toLowerCase()) continue;
    if (keyword(i, 'RENAME')) {
      i++;
      if (keyword(i, 'COLUMN')) i++;
      i++; // source column
      if (!keyword(i++, 'TO')) continue;
    } else if (keyword(i, 'ADD')) {
      i++;
      if (keyword(i, 'COLUMN')) i++;
    } else continue;
    if (words[i]) targets.add(unquote(words[i]).toLowerCase());
  }
  return targets;
}

export const INDEX_DEFINITIONS_SQL =
  "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL";

/** Replace only an exact previously generated definition, never a foreign/custom index. */
export function planConfiguredIndexes(
  table: string, indexes: IndexConfig[], existing: readonly { name?: unknown; sql?: unknown }[],
): string[] {
  const stored = new Map(existing.map(row => [row.name, row.sql]));
  const canonical = (sql: string) => sql.replace(' IF NOT EXISTS', '').replace(/;$/, '');
  return indexes.flatMap(index => {
    const name = configuredIndexName(table, index);
    const [create] = generateIndexDDL(table, [index]);
    const actual = stored.get(name);
    if (actual === canonical(create)) return [];
    if (actual === undefined) return [create];
    const [opposite] = generateIndexDDL(table, [{ ...index, unique: !index.unique }]);
    if (actual !== canonical(opposite)) {
      throw new Error(`Cannot reconcile index '${name}': existing SQL differs from the framework definition.`);
    }
    return [`DROP INDEX ${identifier(name)}`, create];
  });
}

/** An index about to be demoted cannot satisfy a separate field.unique declaration. */
export function indexesForFieldConstraints(table: string, configured: IndexConfig[], actual: SQLiteIndexState[]) {
  const nonUnique = new Set(configured.filter(i => !i.unique).map(i => configuredIndexName(table, i)));
  return actual.filter(i => !nonUnique.has(i.name));
}
