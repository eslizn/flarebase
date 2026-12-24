import {
  Project,
  SyntaxKind,
  type ObjectLiteralExpression,
  type PropertyAssignment,
  type SourceFile,
  IndentationText,
  NewLineKind,
  ts,
} from 'ts-morph';
import { copyFileSync, readFileSync, realpathSync, writeFileSync, renameSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

// ─── Types ───

export interface ConfigEditorOptions {
  configPath: string;
  /** Create .bak backup before writing. Default: true */
  backup?: boolean;
}

export interface FormattingProfile {
  indentationText: IndentationText;
  indentSize: number;
  tabSize: number;
  convertTabsToSpaces: boolean;
  newLineKind: NewLineKind;
  newLineCharacter: '\n' | '\r\n';
}

// ─── Internal Helpers ───

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function detectIndentationText(text: string): Pick<FormattingProfile, 'indentationText' | 'indentSize' | 'tabSize' | 'convertTabsToSpaces'> {
  const spaceIndentLengths: number[] = [];
  let tabIndentedLines = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;

    const match = line.match(/^([ \t]+)/);
    if (!match) continue;

    const indent = match[1];
    if (indent.includes('\t')) {
      tabIndentedLines++;
      continue;
    }

    spaceIndentLengths.push(indent.length);
  }

  if (tabIndentedLines > spaceIndentLengths.length) {
    return {
      indentationText: IndentationText.Tab,
      indentSize: 4,
      tabSize: 4,
      convertTabsToSpaces: false,
    };
  }

  if (spaceIndentLengths.length === 0) {
    return {
      indentationText: IndentationText.TwoSpaces,
      indentSize: 2,
      tabSize: 2,
      convertTabsToSpaces: true,
    };
  }

  const normalizedIndent = spaceIndentLengths.reduce((current, indent) => gcd(current, indent));
  const indentSize = normalizedIndent >= 8 ? 8 : normalizedIndent >= 4 ? 4 : 2;
  const indentationText = indentSize === 8
    ? IndentationText.EightSpaces
    : indentSize === 4
      ? IndentationText.FourSpaces
      : IndentationText.TwoSpaces;

  return {
    indentationText,
    indentSize,
    tabSize: indentSize,
    convertTabsToSpaces: true,
  };
}

function detectFormattingProfile(text: string): FormattingProfile {
  const newLineCharacter = text.includes('\r\n') ? '\r\n' : '\n';
  const newLineKind = newLineCharacter === '\r\n'
    ? NewLineKind.CarriageReturnLineFeed
    : NewLineKind.LineFeed;

  return {
    ...detectIndentationText(text),
    newLineKind,
    newLineCharacter,
  };
}

export function createProject(formatting: FormattingProfile): Project {
  return new Project({
    manipulationSettings: {
      indentationText: formatting.indentationText,
      newLineKind: formatting.newLineKind,
      usePrefixAndSuffixTextForRename: false,
      useTrailingCommas: true,
    },
    compilerOptions: { allowJs: true },
    useInMemoryFileSystem: false,
  });
}

/**
 * Get the ObjectLiteralExpression passed to defineConfig().
 * Supports both:
 *   export default defineConfig({ ... })
 *   export default { ... }
 */
export function getConfigObject(sourceFile: SourceFile): ObjectLiteralExpression {
  // Strategy 1: find defineConfig(...) call
  const calls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);
  for (const call of calls) {
    const expr = call.getExpression();
    if (expr.getText() === 'defineConfig') {
      const args = call.getArguments();
      if (args.length > 0 && args[0].isKind(SyntaxKind.ObjectLiteralExpression)) {
        return args[0] as ObjectLiteralExpression;
      }
    }
  }

  // Strategy 2: export default { ... }
  const defaultExport = sourceFile.getDefaultExportSymbol();
  if (defaultExport) {
    const decl = defaultExport.getDeclarations()[0];
    if (decl) {
      const obj = decl.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression)[0];
      if (obj) return obj;
    }
  }

  throw new Error('Cannot find config object in flarebase.config.ts. Expected defineConfig({ ... }) or export default { ... }');
}

export function propertyNameMatches(entry: PropertyAssignment, key: string): boolean {
  const nameNode = entry.getNameNode();
  if (nameNode.isKind(SyntaxKind.StringLiteral)) {
    return nameNode.getLiteralValue() === key;
  }
  return entry.getName() === key;
}

export function findObjectProperty(parent: ObjectLiteralExpression, key: string): PropertyAssignment | undefined {
  for (const prop of parent.getProperties()) {
    if (prop.isKind(SyntaxKind.PropertyAssignment) && propertyNameMatches(prop, key)) {
      return prop;
    }
  }
  return undefined;
}

// ─── File I/O ───

function backupConfig(configPath: string): void {
  copyFileSync(configPath, `${configPath}.bak`);
}

function atomicSave(sourceFile: SourceFile, configPath: string, formatting: FormattingProfile): void {
  sourceFile.formatText({
    indentSize: formatting.indentSize,
    tabSize: formatting.tabSize,
    convertTabsToSpaces: formatting.convertTabsToSpaces,
    newLineCharacter: formatting.newLineCharacter,
    indentStyle: ts.IndentStyle.Smart,
  });

  // Resolve symlinks so atomic rename replaces the target file rather than unlinking the link.
  const targetPath = realpathSync(configPath);
  const mode = statSync(targetPath).mode & 0o777;
  const tempDir = mkdtempSync(join(dirname(targetPath), '.flarebase-config-'));
  try {
    const tempPath = join(tempDir, 'flarebase.config.ts');
    writeFileSync(tempPath, sourceFile.getFullText(), { encoding: 'utf-8', mode });
    renameSync(tempPath, targetPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function loadAndParse(opts: ConfigEditorOptions): { sourceFile: SourceFile; configObj: ObjectLiteralExpression; formatting: FormattingProfile } {
  const formatting = detectFormattingProfile(readFileSync(opts.configPath, 'utf-8'));
  const project = createProject(formatting);
  const sourceFile = project.addSourceFileAtPath(opts.configPath);
  const configObj = getConfigObject(sourceFile);
  return { sourceFile, configObj, formatting };
}

export function saveWithBackup(opts: ConfigEditorOptions, sourceFile: SourceFile, formatting: FormattingProfile): void {
  if (opts.backup !== false) {
    backupConfig(opts.configPath);
  }
  atomicSave(sourceFile, opts.configPath, formatting);
}


export function toObjectPropertyName(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Add a new storage bucket to the config.
 */

export function quoteString(value: string): string {
  return `'${value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}'`;
}

export function quoteStringArray(values: string[]): string {
  return `[${values.map((value) => quoteString(value)).join(', ')}]`;
}

export function upsertProperty(
  parent: ObjectLiteralExpression,
  key: string,
  initializer: string,
): void {
  const existing = findObjectProperty(parent, key);
  if (existing) {
    existing.setInitializer(initializer);
    return;
  }

  parent.addPropertyAssignment({
    name: toObjectPropertyName(key),
    initializer,
  });
}

export function removeProperty(
  parent: ObjectLiteralExpression,
  key: string,
): void {
  const existing = findObjectProperty(parent, key);
  existing?.remove();
}

export function setBooleanProperty(
  parent: ObjectLiteralExpression,
  key: string,
  value: boolean | undefined,
): void {
  if (value === undefined) return;
  upsertProperty(parent, key, value ? 'true' : 'false');
}

export function setStringProperty(
  parent: ObjectLiteralExpression,
  key: string,
  value: string | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null || value.trim() === '') {
    removeProperty(parent, key);
    return;
  }
  upsertProperty(parent, key, quoteString(value.trim()));
}

export function setNumberProperty(
  parent: ObjectLiteralExpression,
  key: string,
  value: number | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null || Number.isNaN(value)) {
    removeProperty(parent, key);
    return;
  }
  upsertProperty(parent, key, String(value));
}

export function setStringArrayProperty(
  parent: ObjectLiteralExpression,
  key: string,
  values: string[] | undefined,
  options?: { removeWhenEmpty?: boolean },
): void {
  if (values === undefined) return;

  const normalized = values
    .map((value) => value.trim())
    .filter(Boolean);

  if (normalized.length === 0 && options?.removeWhenEmpty) {
    removeProperty(parent, key);
    return;
  }

  upsertProperty(parent, key, quoteStringArray(normalized));
}

export function setExpressionProperty(
  parent: ObjectLiteralExpression,
  key: string,
  initializer: string | null | undefined,
): void {
  if (initializer === undefined) return;
  if (initializer === null || initializer.trim() === '') {
    removeProperty(parent, key);
    return;
  }

  upsertProperty(parent, key, initializer);
}

export function pruneEmptyNestedBlock(
  configObj: ObjectLiteralExpression,
  path: string[],
): void {
  if (path.length === 0) return;

  const block = getNestedBlock(configObj, path);
  if (!block || block.getProperties().length > 0) return;

  const parentPath = path.slice(0, -1);
  const key = path[path.length - 1];
  removeNestedProperty(configObj, parentPath, key);
}

/**
 * Ensure a nested property path exists on config object.
 * e.g., ensureNestedBlock(configObj, ['email', 'subjects']) → returns the `subjects` ObjectLiteralExpression.
 */
export function ensureNestedBlock(
  configObj: ObjectLiteralExpression,
  path: string[],
): ObjectLiteralExpression {
  let current = configObj;
  for (const key of path) {
    let prop = findObjectProperty(current, key);
    if (!prop) {
      current.addPropertyAssignment({
        name: toObjectPropertyName(key),
        initializer: '{}',
      });
      prop = findObjectProperty(current, key);
    }
    current = prop!.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression);
  }
  return current;
}

/**
 * Remove a property from a nested path, cleaning up empty parent objects.
 * e.g., removeNestedProperty(configObj, ['email', 'subjects'], 'verification')
 */
export function removeNestedProperty(
  configObj: ObjectLiteralExpression,
  parentPath: string[],
  key: string,
): void {
  // Navigate to parent
  let current = configObj;
  const ancestors: { obj: ObjectLiteralExpression; key: string }[] = [];

  for (const segment of parentPath) {
    const prop = findObjectProperty(current, segment);
    if (!prop) return; // Path doesn't exist, nothing to remove
    ancestors.push({ obj: current, key: segment });
    try {
      current = prop.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression);
    } catch {
      return; // Not an object, nothing to remove
    }
  }

  // Remove the target property
  const targetProp = findObjectProperty(current, key);
  if (!targetProp) return;
  targetProp.remove();

  // Clean up empty parent objects (bottom-up)
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const { obj, key: parentKey } = ancestors[i];
    const parentProp = findObjectProperty(obj, parentKey);
    if (!parentProp) break;
    try {
      const parentObj = parentProp.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression);
      if (parentObj.getProperties().length === 0) {
        parentProp.remove();
      } else {
        break; // Parent still has properties, stop cleanup
      }
    } catch {
      break;
    }
  }
}

/**
 * Get a nested object block (without creating it). Returns undefined if any part of the path is missing.
 */
export function getNestedBlock(
  configObj: ObjectLiteralExpression,
  path: string[],
): ObjectLiteralExpression | undefined {
  let current: ObjectLiteralExpression = configObj;
  for (const key of path) {
    const prop = current.getProperty(key) as PropertyAssignment | undefined;
    if (!prop) return undefined;
    const init = prop.getInitializerIfKind(SyntaxKind.ObjectLiteralExpression);
    if (!init) return undefined;
    current = init;
  }
  return current;
}
