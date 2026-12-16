export interface WranglerR2Bucket {
  binding: string;
  bucketName: string;
  jurisdiction?: string;
}

export interface WranglerD1Database {
  binding: string;
  databaseName: string;
  databaseId?: string;
}

export interface WranglerKvNamespace {
  binding: string;
  id?: string;
}

export interface WranglerVectorize {
  binding: string;
  indexName: string;
}

export interface WranglerResourceConfig {
  workerName: string;
  accountId?: string;
  r2Buckets: WranglerR2Bucket[];
  d1Databases: WranglerD1Database[];
  kvNamespaces: WranglerKvNamespace[];
  vectorizeIndexes: WranglerVectorize[];
}

function stripTomlLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function getTomlBlockValues(content: string, blockName: string): string[] {
  const blocks: string[] = [];
  let collecting = false;
  let current: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const stripped = stripTomlLineComment(rawLine).trim();
    const arrayHeader = stripped.match(/^\[\[([^\]]+)\]\]$/);
    if (arrayHeader) {
      if (collecting) blocks.push(current.join('\n'));
      collecting = arrayHeader[1].trim() === blockName;
      current = [];
      continue;
    }
    if (/^\[[^\]]+\]$/.test(stripped)) {
      if (collecting) blocks.push(current.join('\n'));
      collecting = false;
      current = [];
      continue;
    }
    if (collecting && stripped) {
      current.push(stripped);
    }
  }
  if (collecting) blocks.push(current.join('\n'));
  return blocks;
}

function decodeTomlString(match: RegExpMatchArray | null): string | undefined {
  if (!match) return undefined;
  if (match[2] !== undefined) return match[2];
  if (match[1] === undefined) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return undefined;
  }
}

function readTomlString(block: string, key: string): string | undefined {
  const match = block.match(new RegExp(
    `^\\s*${key}\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|'([^']*)')`,
    'm',
  ));
  return decodeTomlString(match);
}

function readTopLevelTomlString(content: string, key: string): string | undefined {
  const topLevelLines: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    topLevelLines.push(line);
  }
  return readTomlString(topLevelLines.join('\n'), key);
}

const WRANGLER_MAIN_KEY = `(?:main|"main"|'main')`;

export function readWranglerMain(content: string): string | undefined {
  return readTopLevelTomlString(content, WRANGLER_MAIN_KEY);
}

export function setWranglerMain(content: string, main: string): string {
  const rootEnd = /^[ \t]*\[/m.exec(content)?.index ?? content.length;
  const root = content.slice(0, rootEnd);
  const assignment = new RegExp(`^[ \\t]*${WRANGLER_MAIN_KEY}[ \\t]*=.*$`, 'm');
  const line = `main = ${JSON.stringify(main)}`;
  const updated = assignment.test(root)
    ? root.replace(assignment, () => line)
    : `${root.trimEnd()}\n${line}\n`;
  return updated + content.slice(rootEnd);
}

export function parseWranglerResourceConfig(content: string): WranglerResourceConfig {
  const workerName = readTopLevelTomlString(content, 'name') ?? '';
  const accountId = readTopLevelTomlString(content, 'account_id');
  const r2Buckets: WranglerR2Bucket[] = [];
  for (const block of getTomlBlockValues(content, 'r2_buckets')) {
    const binding = readTomlString(block, 'binding');
    const bucketName = readTomlString(block, 'bucket_name');
    if (!binding || !bucketName) continue;

    const bucket: WranglerR2Bucket = { binding, bucketName };
    const jurisdiction = readTomlString(block, 'jurisdiction');
    if (jurisdiction) {
      bucket.jurisdiction = jurisdiction;
    }
    r2Buckets.push(bucket);
  }

  const d1Databases: WranglerD1Database[] = [];
  for (const block of getTomlBlockValues(content, 'd1_databases')) {
    const binding = readTomlString(block, 'binding');
    const databaseName = readTomlString(block, 'database_name');
    if (!binding || !databaseName) continue;

    const databaseId = readTomlString(block, 'database_id');
    d1Databases.push({ binding, databaseName, databaseId });
  }

  const kvNamespaces: WranglerKvNamespace[] = [];
  for (const block of getTomlBlockValues(content, 'kv_namespaces')) {
    const binding = readTomlString(block, 'binding');
    if (!binding) continue;

    const id = readTomlString(block, 'id');
    kvNamespaces.push({ binding, id });
  }

  const vectorizeIndexes: WranglerVectorize[] = [];
  for (const block of getTomlBlockValues(content, 'vectorize')) {
    const binding = readTomlString(block, 'binding');
    const indexName = readTomlString(block, 'index_name');
    if (!binding || !indexName) continue;
    vectorizeIndexes.push({ binding, indexName });
  }

  return {
    workerName,
    accountId,
    r2Buckets,
    d1Databases,
    kvNamespaces,
    vectorizeIndexes,
  };
}
