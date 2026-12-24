import { RESERVED_HOSTED_WORKER_SECRET_NAMES } from './wrangler-secrets.js';

const FLAREBASE_ASSETS_DIRECTORY = '.flarebase/runtime/server/app-assets';
const LEGACY_FLAREBASE_ASSETS_DIRECTORY = '.flarebase/runtime/server/admin-build';
const FLAREBASE_ASSETS_BINDING = 'ASSETS';
const WORKER_BINDING_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_COMPILE_TIME_BUILD_SELECTORS = [
  'FLAREBASE_TEST_BUILD',
  'FLAREBASE_LOCAL_DEV_BUILD',
] as const;

export function isSafeWorkerBindingName(value: unknown): value is string {
  return typeof value === 'string' && WORKER_BINDING_NAME_PATTERN.test(value);
}

export function ensureRequiredCompatibilityFlags(
  wranglerToml: string,
  requiredFlags: string[] | undefined,
): { normalized: string; changed: boolean } {
  const required = [...new Set(requiredFlags ?? [])].filter(Boolean);
  if (required.length === 0) {
    return { normalized: wranglerToml, changed: false };
  }

  const firstSection = /^[ \t]*\[/m.exec(wranglerToml);
  const rootEnd = firstSection?.index ?? wranglerToml.length;
  const root = wranglerToml.slice(0, rootEnd);
  const remainder = wranglerToml.slice(rootEnd);
  const assignmentPattern = /^[ \t]*compatibility_flags[ \t]*=[ \t]*\[([\s\S]*?)\]/m;
  const assignment = assignmentPattern.exec(root);
  if (assignment) {
    const existing = [...assignment[1].matchAll(/["']([^"']+)["']/g)]
      .map((match) => match[1]);
    const flags = [...new Set([...existing, ...required])];
    if (required.every((flag) => existing.includes(flag))) {
      return { normalized: wranglerToml, changed: false };
    }
    const normalizedAssignment = `compatibility_flags = [${flags.map((flag) => JSON.stringify(flag)).join(', ')}]`;
    return {
      normalized: `${root.replace(assignment[0], normalizedAssignment)}${remainder}`,
      changed: true,
    };
  }

  const assignmentLine = `compatibility_flags = [${required.map((flag) => JSON.stringify(flag)).join(', ')}]`;
  const compatibilityDatePattern = /^([ \t]*compatibility_date[ \t]*=.*)$/m;
  if (compatibilityDatePattern.test(root)) {
    return {
      normalized: `${root.replace(
        compatibilityDatePattern,
        `$1\n${assignmentLine}`,
      )}${remainder}`,
      changed: true,
    };
  }

  const normalizedRoot = root.replace(/\s*$/, '');
  const separator = remainder.length > 0 ? '\n\n' : '\n';
  return {
    normalized: `${normalizedRoot}\n${assignmentLine}${separator}${remainder}`,
    changed: true,
  };
}

export function ensureWranglerVars(
  wranglerToml: string,
  vars: Record<string, string | undefined>,
): { normalized: string; changed: boolean } {
  const entries = Object.entries(vars).filter((entry): entry is [string, string] => entry[1] !== undefined);
  if (entries.length === 0) return { normalized: wranglerToml, changed: false };

  const lines = wranglerToml.split(/\r?\n/);
  const rootVarsIndex = lines.findIndex((line) => stripTomlComment(line).trim() === '[vars]');
  let changed = false;

  if (rootVarsIndex === -1) {
    const assignments = entries.map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n');
    const normalized = wranglerToml.replace(/\s*$/, '');
    return {
      normalized: `${normalized}\n\n[vars]\n${assignments}\n`,
      changed: true,
    };
  }

  for (const [key, value] of entries) {
    const assignment = `${key} = ${JSON.stringify(value)}`;
    let blockEnd = lines.length;
    for (let index = rootVarsIndex + 1; index < lines.length; index += 1) {
      if (/^\s*\[/.test(stripTomlComment(lines[index]!))) {
        blockEnd = index;
        break;
      }
    }

    const keyPattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
    let existingIndex = -1;
    for (let index = rootVarsIndex + 1; index < blockEnd; index += 1) {
      if (keyPattern.test(stripTomlComment(lines[index]!))) {
        existingIndex = index;
        break;
      }
    }

    if (existingIndex !== -1) {
      if (lines[existingIndex]!.trim() !== assignment) {
        lines[existingIndex] = assignment;
        changed = true;
      }
    } else {
      lines.splice(rootVarsIndex + 1, 0, assignment);
      changed = true;
    }
  }

  return { normalized: changed ? lines.join('\n') : wranglerToml, changed };
}

export function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#') return line.slice(0, index);
  }
  return line;
}

function findTomlEquals(value: string, start = 0): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '=') return index;
    if (character === '}') return -1;
  }
  return -1;
}

function parseTomlKeyPath(value: string): string[] | null {
  const path: string[] = [];
  let index = 0;
  const skipWhitespace = () => {
    while (index < value.length && /\s/.test(value[index])) index += 1;
  };

  while (index < value.length) {
    skipWhitespace();
    if (index >= value.length) break;
    const start = index;
    let key: string;
    if (value[index] === '"' || value[index] === "'") {
      const quote = value[index];
      index += 1;
      let escaped = false;
      while (index < value.length) {
        const character = value[index];
        index += 1;
        if (quote === '"' && escaped) {
          escaped = false;
          continue;
        }
        if (quote === '"' && character === '\\') {
          escaped = true;
          continue;
        }
        if (character === quote) break;
      }
      if (value[index - 1] !== quote) return null;
      const raw = value.slice(start, index);
      try {
        key = quote === '"' ? JSON.parse(raw) as string : raw.slice(1, -1);
      } catch {
        return null;
      }
    } else {
      const match = value.slice(index).match(/^[A-Za-z0-9_-]+/);
      if (!match) return null;
      key = match[0];
      index += key.length;
    }
    path.push(key);
    skipWhitespace();
    if (index >= value.length) break;
    if (value[index] !== '.') return null;
    index += 1;
  }

  return path.length > 0 ? path : null;
}

function skipTomlValue(value: string, start: number): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let arrayDepth = 0;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '[') arrayDepth += 1;
    else if (character === ']') arrayDepth = Math.max(0, arrayDepth - 1);
    else if (arrayDepth === 0 && (character === ',' || character === '}')) return index;
  }
  return value.length;
}

function scanInlineTomlTable(
  value: string,
  start: number,
  parentPath: string[],
  onPath: (path: string[]) => void,
): number {
  let index = start + 1;
  while (index < value.length) {
    while (index < value.length && (value[index] === ',' || /\s/.test(value[index]))) index += 1;
    if (value[index] === '}') return index + 1;

    const equals = findTomlEquals(value, index);
    if (equals === -1) return value.length;
    const keyPath = parseTomlKeyPath(value.slice(index, equals));
    if (!keyPath) return value.length;
    const fullPath = [...parentPath, ...keyPath];
    onPath(fullPath);

    index = equals + 1;
    while (index < value.length && /\s/.test(value[index])) index += 1;
    if (value[index] === '{') {
      index = scanInlineTomlTable(value, index, fullPath, onPath);
    } else {
      index = skipTomlValue(value, index);
    }
    if (value[index] === '}') return index + 1;
  }
  return index;
}

export function assertNoProtectedWranglerRuntimeSelectors(wranglerToml: string): void {
  const protectedNames = new Set<string>(RESERVED_HOSTED_WORKER_SECRET_NAMES);
  // This one is a CLI-owned public var and is normalized below instead of
  // rejected. It is still forbidden as a Worker secret by deploy preflight.
  protectedNames.delete('FLAREBASE_RUNTIME_MODE');
  const found = new Set<string>();
  let sectionPath: string[] = [];
  const collectPath = (path: string[]) => {
    const name = path.at(-1);
    if (!name) return;
    const scopes = path.slice(0, -1).map((segment) => segment.toLowerCase());
    if (scopes.includes('vars') && protectedNames.has(name)) found.add(name);
    if (
      scopes.includes('define')
      && (RESERVED_COMPILE_TIME_BUILD_SELECTORS as readonly string[]).includes(name)
    ) found.add(name);
  };

  for (const rawLine of wranglerToml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const section = line.startsWith('[')
      && line.endsWith(']')
      && !line.startsWith('[[')
      && !line.endsWith(']]')
      ? line.slice(1, -1)
      : null;
    if (section !== null && !section.includes('[') && !section.includes(']')) {
      sectionPath = parseTomlKeyPath(section) ?? [];
      continue;
    }

    const equals = findTomlEquals(line);
    if (equals === -1) continue;
    const keyPath = parseTomlKeyPath(line.slice(0, equals));
    if (!keyPath) continue;
    const fullPath = [...sectionPath, ...keyPath];
    collectPath(fullPath);

    let valueStart = equals + 1;
    while (valueStart < line.length && /\s/.test(line[valueStart])) valueStart += 1;
    if (line[valueStart] === '{') {
      scanInlineTomlTable(line, valueStart, fullPath, collectPath);
    }
  }
  if (found.size === 0) return;

  throw new Error(
    `wrangler.toml must not define protected hosted runtime selector(s): ${[...found].join(', ')}. `
    + 'Remove them from [vars], environment vars, and [define]; configure production behavior in flarebase.config.ts. '
    + 'FLAREBASE_TEST_BUILD is reserved for the dedicated test-only Wrangler config; '
    + 'FLAREBASE_LOCAL_DEV_BUILD is injected only by the FlareBase CLI dev command.',
  );
}

export function transformTomlSections(
  content: string,
  headerMatcher: (headerTrimmed: string) => boolean,
  transformSection: (sectionText: string) => string,
): string {
  const lines = content.split(/(?<=\n)/);
  const output: string[] = [];
  let inTargetSection = false;
  let buffer: string[] = [];

  const flush = () => {
    if (!inTargetSection) return;
    output.push(transformSection(buffer.join('')));
    buffer = [];
    inTargetSection = false;
  };

  for (const line of lines) {
    const trimmedHeader = stripTomlComment(line).trim();
    if (/^\[\[?[^[\]]+\]\]?$/.test(trimmedHeader)) {
      flush();
      if (headerMatcher(trimmedHeader)) {
        inTargetSection = true;
        buffer.push(line);
        continue;
      }
    }
    if (inTargetSection) {
      buffer.push(line);
    } else {
      output.push(line);
    }
  }
  flush();
  return output.join('');
}

function readAssetsDirectory(block: string): string | null {
  for (const line of block.split(/\r?\n/)) {
    const stripped = stripTomlComment(line).trim();
    const match = stripped.match(/^directory\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')$/);
    if (match) return match[1] ?? match[2] ?? null;
  }
  return null;
}

function normalizeAssetsDirectory(directory: string | null): string | null {
  if (!directory) return null;
  return directory
    .replace(/\\\\/g, '/')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
}

export function hasAssetsBlock(wranglerToml: string): boolean {
  return wranglerToml.split(/\r?\n/).some((line) => stripTomlComment(line).trim() === '[assets]');
}

export function normalizeLegacyFlareBaseAssetsDirectory(
  wranglerToml: string,
): { normalized: string; changed: boolean } {
  let changed = false;

  const normalized = transformTomlSections(
    wranglerToml,
    (header) => header === '[assets]',
    (block) => {
      const normalizedDirectory = normalizeAssetsDirectory(readAssetsDirectory(block));
      const hasAssetsBinding = block.split(/\r?\n/).some((line) =>
        /^binding\s*=\s*(?:"ASSETS"|'ASSETS')$/.test(stripTomlComment(line).trim()),
      );
      const isFlareBaseAssetsBlock =
        hasAssetsBinding ||
        normalizedDirectory === FLAREBASE_ASSETS_DIRECTORY ||
        normalizedDirectory === LEGACY_FLAREBASE_ASSETS_DIRECTORY;

      if (!isFlareBaseAssetsBlock || normalizedDirectory !== LEGACY_FLAREBASE_ASSETS_DIRECTORY) {
        return block;
      }

      changed = true;
      return block
        .split(/(?<=\n)/)
        .map((line) => {
          const stripped = stripTomlComment(line).trim();
          if (!/^directory\s*=\s*(?:"[^"\n]*"|'[^'\n]*')$/.test(stripped)) return line;
          const indent = line.match(/^\s*/)?.[0] ?? '';
          const eol = line.endsWith('\n') ? '\n' : '';
          return `${indent}directory = "${FLAREBASE_ASSETS_DIRECTORY}"${eol}`;
        })
        .join('');
    },
  );

  return { normalized, changed };
}

function isFlareBaseAssetsBlock(block: string): boolean {
  const normalizedDirectory = normalizeAssetsDirectory(readAssetsDirectory(block));
  const hasAssetsBinding = block.split(/\r?\n/).some((line) =>
    /^binding\s*=\s*(?:"ASSETS"|'ASSETS')$/.test(stripTomlComment(line).trim()),
  );
  return (
    hasAssetsBinding
    || normalizedDirectory === FLAREBASE_ASSETS_DIRECTORY
    || normalizedDirectory === LEGACY_FLAREBASE_ASSETS_DIRECTORY
  );
}

export function normalizeAssetsRunWorkerFirst(
  wranglerToml: string,
): { normalized: string; changed: boolean } {
  const {
    normalized: normalizedLegacyAssets,
    changed: normalizedLegacyAssetsDirectory,
  } = normalizeLegacyFlareBaseAssetsDirectory(wranglerToml);
  let changed = normalizedLegacyAssetsDirectory;

  const normalized = transformTomlSections(
    normalizedLegacyAssets,
    (header) => header === '[assets]',
    (block) => {
      if (!isFlareBaseAssetsBlock(block)) return block;
      const lines = block.split(/\r?\n/);
      let hasRunWorkerFirstTrue = false;
      let runWorkerFirstIndex = -1;
      for (let i = 0; i < lines.length; i++) {
        const stripped = stripTomlComment(lines[i]!).trim();
        if (stripped === 'run_worker_first = true') {
          hasRunWorkerFirstTrue = true;
          break;
        }
        if (/^run_worker_first\s*=\s*(true|false)$/.test(stripped)) {
          runWorkerFirstIndex = i;
        }
      }
      if (hasRunWorkerFirstTrue) return block;

      changed = true;
      if (runWorkerFirstIndex >= 0) {
        const indent = lines[runWorkerFirstIndex]!.match(/^\s*/)?.[0] ?? '';
        lines[runWorkerFirstIndex] = `${indent}run_worker_first = true`;
        return lines.join('\n');
      }

      const trimmed = block.replace(/\s*$/, '');
      return `${trimmed}\nrun_worker_first = true${block.endsWith('\n') ? '\n' : ''}`;
    },
  );

  return { normalized, changed };
}

export function ensureManagedAssetsBlock(
  wranglerToml: string,
  includeManagedAssets = true,
): { normalized: string; changed: boolean } {
  if (!includeManagedAssets) {
    let changed = false;
    const stripped = transformTomlSections(
      wranglerToml,
      (header) => header === '[assets]',
      (block) => {
        if (!isFlareBaseAssetsBlock(block)) return block;
        changed = true;
        return '';
      },
    );
    return { normalized: stripped, changed };
  }

  const { normalized, changed } = normalizeAssetsRunWorkerFirst(wranglerToml);

  if (hasAssetsBlock(normalized)) {
    return { normalized, changed };
  }

  const trimmed = normalized.replace(/\s*$/, '');
  return {
    normalized: `${trimmed}\n\n[assets]\ndirectory = "${FLAREBASE_ASSETS_DIRECTORY}"\nbinding = "${FLAREBASE_ASSETS_BINDING}"\nrun_worker_first = true\n`,
    changed: true,
  };
}

export function maskTomlComments(value: string): string {
  const characters = value.split('');
  let quote = '';
  let escaped = false;
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];
    if (quote) {
      if (quote === '"' && character === '\\' && !escaped) {
        escaped = true;
        continue;
      }
      if (character === quote && !escaped) quote = '';
      escaped = false;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character !== '#') continue;
    while (index < characters.length && characters[index] !== '\n') {
      characters[index] = ' ';
      index += 1;
    }
  }
  return characters.join('');
}

export function quotedAssignment(value: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`).exec(value);
  return match?.[1] ?? null;
}

export function rootTableRange(maskedToml: string, tableName: string): {
  headerStart: number;
  bodyStart: number;
  bodyEnd: number;
} | null {
  const header = new RegExp(`^[ \\t]*\\[${tableName}\\][^\\n]*(?:\\n|$)`, 'm').exec(maskedToml);
  if (!header || header.index === undefined) return null;
  const bodyStart = header.index + header[0].length;
  const nextHeader = /^[ \t]*\[(?:\[)?[^\n]+\]\]?[ \t]*(?:#.*)?$/m.exec(
    maskedToml.slice(bodyStart),
  );
  return {
    headerStart: header.index,
    bodyStart,
    bodyEnd: nextHeader?.index === undefined ? maskedToml.length : bodyStart + nextHeader.index,
  };
}

export function arrayTableBlocks(maskedToml: string, tableName: string): string[] {
  const blocks: string[] = [];
  const headerPattern = new RegExp(`^[ \\t]*\\[\\[${tableName}\\]\\][^\\n]*(?:\\n|$)`, 'gm');
  for (const header of maskedToml.matchAll(headerPattern)) {
    if (header.index === undefined) continue;
    const bodyStart = header.index + header[0].length;
    const nextHeader = /^[ \t]*\[(?:\[)?[^\n]+\]\]?[ \t]*(?:#.*)?$/m.exec(
      maskedToml.slice(bodyStart),
    );
    const bodyEnd = nextHeader?.index === undefined
      ? maskedToml.length
      : bodyStart + nextHeader.index;
    blocks.push(maskedToml.slice(bodyStart, bodyEnd));
  }
  return blocks;
}
