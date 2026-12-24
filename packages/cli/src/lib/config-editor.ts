/**
 * Config Editor — ts-morph AST manipulation of flarebase.config.ts
 *
 * Surgically edits the config file while preserving:
 * - User comments
 * - Formatting / indentation
 * - rules, hooks, and other function expressions
 * - Non-schema config (auth, cors, storage, etc.)
 *
 *
 */
import { SyntaxKind, type ObjectLiteralExpression, type PropertyAssignment } from 'ts-morph';
import type { SchemaField, FieldType, IndexConfig, FkReference } from '@flarebase/shared';
import {
  ensureNestedBlock,
  findObjectProperty,
  loadAndParse,
  quoteString,
  removeProperty,
  saveWithBackup,
  toObjectPropertyName,
  upsertProperty,
  type ConfigEditorOptions,
} from './config-editor-ast.js';

export type { ConfigEditorOptions };
export {
  setAuthSettings,
  type EditableAuthSettings,
  type EditableOAuthProviderConfig,
} from './config-editor-auth.js';
export {
  removeEmailOverride,
  removeEmailOverrideForLocale,
  setEmailSubject,
  setEmailSubjectForLocale,
  setEmailTemplate,
  setEmailTemplateForLocale,
} from './config-editor-email.js';

// ─── Validation Constants ───

const VALID_FIELD_TYPES: FieldType[] = ['string', 'text', 'number', 'boolean', 'datetime', 'json'];
const AUTO_FIELDS = ['id', 'createdAt', 'updatedAt'];

function tablesBlock(config: ObjectLiteralExpression, create: boolean): ObjectLiteralExpression | undefined {
  if (findObjectProperty(config, 'databases')) {
    throw new Error('The Schema Editor requires a single database.tables config; the old databases layout is not supported.');
  }
  const getObject = (parent: ObjectLiteralExpression, name: string) => {
    const property = findObjectProperty(parent, name);
    if (!property && !create) return undefined;
    const existingAny = property ?? parent.getProperty(name);
    if (existingAny && !existingAny.isKind(SyntaxKind.PropertyAssignment)) {
      throw new Error(`Expected an inline object for '${name}'.`);
    }
    const assignment = property ?? parent.addPropertyAssignment({ name: toObjectPropertyName(name), initializer: '{}' });
    return assignment.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression);
  };
  const database = getObject(config, 'database');
  return database ? getObject(database, 'tables') : undefined;
}

function findTable(config: ObjectLiteralExpression, name: string) {
  validateTableName(name);
  const tables = tablesBlock(config, false);
  const prop = tables ? findObjectProperty(tables, name) : undefined;
  if (!tables || !prop) {
    throw new Error(`Table '${name}' not found in database.tables. Plugin tables must be edited in their own source.`);
  }
  return { tablesBlock: tables, tableBlock: prop.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression), prop };
}

function assertUnusedTableName(tables: ObjectLiteralExpression, name: string): void {
  if (tables.getProperties().some((entry) => {
    if (!entry.isKind(SyntaxKind.PropertyAssignment)) return false;
    const nameNode = entry.getNameNode();
    const key = nameNode.isKind(SyntaxKind.StringLiteral) ? nameNode.getLiteralValue() : entry.getName();
    return key.toLowerCase() === name.toLowerCase();
  })) {
    throw new Error(`Table '${name}' already exists in database.tables.`);
  }
}

/**
 * Get or create the `schema` property inside a table config object.
 */
function ensureSchemaBlock(tableBlock: ObjectLiteralExpression): ObjectLiteralExpression {
  let schemaProp = tableBlock.getProperty('schema') as PropertyAssignment | undefined;
  if (!schemaProp) {
    tableBlock.insertPropertyAssignment(0, {
      name: 'schema',
      initializer: '{}',
    });
    schemaProp = tableBlock.getProperty('schema') as PropertyAssignment;
  }
  return schemaProp.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression);
}


// ─── Serialization ───

function serializeSchemaField(field: SchemaField): string {
  const parts: string[] = [];
  parts.push(`type: '${field.type}'`);
  if (field.required !== undefined) parts.push(`required: ${JSON.stringify(field.required)}`);
  if (field.unique !== undefined) parts.push(`unique: ${JSON.stringify(field.unique)}`);
  if (field.default !== undefined) parts.push(`default: ${JSON.stringify(field.default)}`);
  if (field.primaryKey !== undefined) parts.push(`primaryKey: ${JSON.stringify(field.primaryKey)}`);
  if (field.min !== undefined) parts.push(`min: ${JSON.stringify(field.min)}`);
  if (field.max !== undefined) parts.push(`max: ${JSON.stringify(field.max)}`);
  if (field.pattern !== undefined) parts.push(`pattern: ${quoteString(field.pattern)}`);
  if (field.enum !== undefined && field.enum.length > 0) {
    parts.push(`enum: [${field.enum.map(quoteString).join(', ')}]`);
  }
  if (field.onUpdate !== undefined) parts.push(`onUpdate: ${quoteString(field.onUpdate)}`);
  if (field.references !== undefined) {
    if (typeof field.references === 'string') {
      parts.push(`references: ${quoteString(field.references)}`);
    } else {
      const ref = field.references as FkReference;
      const refParts = [`table: ${quoteString(ref.table)}`];
      if (ref.column) refParts.push(`column: ${quoteString(ref.column)}`);
      if (ref.onDelete) refParts.push(`onDelete: ${quoteString(ref.onDelete)}`);
      if (ref.onUpdate) refParts.push(`onUpdate: ${quoteString(ref.onUpdate)}`);
      parts.push(`references: { ${refParts.join(', ')} }`);
    }
  }
  if (field.check !== undefined) parts.push(`check: ${quoteString(field.check)}`);
  return `{ ${parts.join(', ')} }`;
}

function serializeSchema(schema: Record<string, SchemaField>): string {
  if (Object.keys(schema).length === 0) return '{}';
  const lines: string[] = [];
  for (const [name, field] of Object.entries(schema)) {
    lines.push(`${name}: ${serializeSchemaField(field)},`);
  }
  return `{\n            ${lines.join('\n            ')}\n          }`;
}

function serializeIndexConfig(idx: IndexConfig): string {
  const parts: string[] = [];
  parts.push(`fields: [${idx.fields.map(quoteString).join(', ')}]`);
  if (idx.unique) parts.push(`unique: true`);
  return `{ ${parts.join(', ')} }`;
}

// ─── Validation ───

function validateFieldType(type: string): asserts type is FieldType {
  if (!VALID_FIELD_TYPES.includes(type as FieldType)) {
    throw new Error(`Invalid field type '${type}'. Must be one of: ${VALID_FIELD_TYPES.join(', ')}`);
  }
}

function validateColumnName(columnName: string): void {
  if (AUTO_FIELDS.includes(columnName)) {
    throw new Error(`Cannot add/modify auto-field '${columnName}'. Auto-fields (id, createdAt, updatedAt) are managed by the system.`);
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(columnName)) {
    throw new Error(`Invalid column name '${columnName}'. Must start with a letter or underscore, followed by alphanumeric or underscore.`);
  }
}

function validateTableName(name: string): void {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/i.test(name) || name.toLowerCase().startsWith('sqlite_')) {
    throw new Error(`Invalid table name '${name}'. Use letters, numbers, and underscores, starting with a letter; sqlite_ is reserved.`);
  }
}

function validateBucketName(name: string): void {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)) {
    throw new Error(`Invalid bucket name '${name}'. Use letters, numbers, dashes, and underscores, starting with a letter.`);
  }
}

export async function addStorageBucket(
  opts: ConfigEditorOptions,
  bucketName: string,
): Promise<void> {
  validateBucketName(bucketName);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const bucketsBlock = ensureNestedBlock(configObj, ['storage', 'buckets']);
  const existing = bucketsBlock.getProperty(bucketName);
  if (existing) {
    throw new Error(`Storage bucket '${bucketName}' already exists.`);
  }

  bucketsBlock.addPropertyAssignment({
    name: toObjectPropertyName(bucketName),
    initializer: '{}',
  });

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Add a new table to the config.
 */
export async function addTable(
  opts: ConfigEditorOptions,
  tableName: string,
  schema: Record<string, SchemaField>,
): Promise<void> {
  validateTableName(tableName);
  for (const [colName, field] of Object.entries(schema)) {
    validateColumnName(colName);
    validateFieldType(field.type);
  }

  const { sourceFile, configObj, formatting } = loadAndParse(opts);

  const tables = tablesBlock(configObj, true)!;
  assertUnusedTableName(tables, tableName);

  const schemaStr = serializeSchema(schema);
  tables.addPropertyAssignment({
    name: tableName,
    initializer: `{\n          schema: ${schemaStr},\n        }`,
  });

  saveWithBackup(opts, sourceFile, formatting);
}

function syncAdminMenuTable(
  configObj: ObjectLiteralExpression,
  oldName: string,
  newName: string | null,
): void {
  const adminProp = configObj.getProperty('admin');
  if (!adminProp?.isKind(SyntaxKind.PropertyAssignment)) return;
  const adminObj = adminProp.getInitializer();
  if (!adminObj?.isKind(SyntaxKind.ObjectLiteralExpression)) return;
  const menuProp = adminObj.getProperty('menu');
  if (!menuProp?.isKind(SyntaxKind.PropertyAssignment)) return;
  const menuArray = menuProp.getInitializer();
  if (!menuArray?.isKind(SyntaxKind.ArrayLiteralExpression)) return;

  const elements = menuArray.getElements();
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const element = elements[i];
    if (!element?.isKind(SyntaxKind.ObjectLiteralExpression)) continue;
    const tableProp = element.getProperty('table');
    if (!tableProp?.isKind(SyntaxKind.PropertyAssignment)) continue;
    const init = tableProp.getInitializer();
    if (!init?.isKind(SyntaxKind.StringLiteral)) continue;
    if (init.getLiteralValue() !== oldName) continue;
    if (newName === null) {
      menuArray.removeElement(i);
    } else {
      init.setLiteralValue(newName);
    }
  }
}

/**
 * Remove a table from the config.
 */
export async function removeTable(
  opts: ConfigEditorOptions,
  tableName: string,
): Promise<void> {
  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tablesBlock } = findTable(configObj, tableName);

  const prop = tablesBlock.getProperty(tableName);
  if (prop) prop.remove();
  syncAdminMenuTable(configObj, tableName, null);

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Rename a table.
 */
export async function renameTable(
  opts: ConfigEditorOptions,
  oldName: string,
  newName: string,
): Promise<void> {
  validateTableName(newName);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);

  const { tablesBlock: tables, prop } = findTable(configObj, oldName);
  assertUnusedTableName(tables, newName);
  prop.rename(newName);
  syncAdminMenuTable(configObj, oldName, newName);

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Add a column to a table's schema.
 */
export async function addColumn(
  opts: ConfigEditorOptions,
  tableName: string,
  columnName: string,
  fieldDef: SchemaField,
): Promise<void> {
  validateColumnName(columnName);
  validateFieldType(fieldDef.type);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tableBlock } = findTable(configObj, tableName);
  const schemaBlock = ensureSchemaBlock(tableBlock);

  // Check column doesn't already exist
  if (schemaBlock.getProperty(columnName)) {
    throw new Error(`Column '${columnName}' already exists in table '${tableName}'.`);
  }

  schemaBlock.addPropertyAssignment({
    name: columnName,
    initializer: serializeSchemaField(fieldDef),
  });

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Remove a column from a table's schema.
 */
export async function removeColumn(
  opts: ConfigEditorOptions,
  tableName: string,
  columnName: string,
): Promise<void> {
  validateColumnName(columnName);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tableBlock } = findTable(configObj, tableName);
  const schemaBlock = ensureSchemaBlock(tableBlock);

  const prop = schemaBlock.getProperty(columnName);
  if (!prop) {
    throw new Error(`Column '${columnName}' not found in table '${tableName}'.`);
  }
  prop.remove();

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Update a column's field definition.
 * Partial update: only specified keys are changed.
 */
export async function updateColumn(
  opts: ConfigEditorOptions,
  tableName: string,
  columnName: string,
  fieldDef: Partial<SchemaField>,
): Promise<void> {
  if (AUTO_FIELDS.includes(columnName)) {
    throw new Error(`Cannot modify auto-field '${columnName}'.`);
  }
  if (fieldDef.type) validateFieldType(fieldDef.type);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tableBlock } = findTable(configObj, tableName);
  const schemaBlock = ensureSchemaBlock(tableBlock);

  const prop = schemaBlock.getProperty(columnName) as PropertyAssignment | undefined;
  if (!prop) {
    throw new Error(`Column '${columnName}' not found in table '${tableName}'.`);
  }

  // Update in place so properties not handled by serializeSchemaField are preserved.
  const currentObj = prop.getInitializerIfKindOrThrow(SyntaxKind.ObjectLiteralExpression);
  for (const [key, value] of Object.entries(fieldDef)) {
    if (value === undefined) {
      removeProperty(currentObj, key);
      continue;
    }
    const serialized = serializeSchemaField({ type: 'string', [key]: value } as SchemaField);
    const match = serialized.match(/type:\s*'string'(?:,\s*(.+))?\s*\}$/);
    const assignment = match?.[1];
    if (key === 'type') {
      upsertProperty(currentObj, 'type', quoteString(String(value)));
    } else if (assignment) {
      const colonIdx = assignment.indexOf(':');
      if (colonIdx !== -1) {
        upsertProperty(currentObj, key, assignment.slice(colonIdx + 1).trim());
      }
    } else {
      upsertProperty(currentObj, key, JSON.stringify(value));
    }
  }

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Add an index to a table.
 */
export async function addIndex(
  opts: ConfigEditorOptions,
  tableName: string,
  indexDef: IndexConfig,
): Promise<void> {
  if (!indexDef.fields || indexDef.fields.length === 0) {
    throw new Error('Index must have at least one field.');
  }

  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tableBlock } = findTable(configObj, tableName);

  let indexesProp = tableBlock.getProperty('indexes') as PropertyAssignment | undefined;
  if (!indexesProp) {
    tableBlock.addPropertyAssignment({
      name: 'indexes',
      initializer: '[]',
    });
    indexesProp = tableBlock.getProperty('indexes') as PropertyAssignment;
  }

  const arr = indexesProp.getInitializerIfKindOrThrow(SyntaxKind.ArrayLiteralExpression);
  arr.addElement(serializeIndexConfig(indexDef));

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Remove an index from a table by its position (0-based).
 */
export async function removeIndex(
  opts: ConfigEditorOptions,
  tableName: string,
  indexIdx: number,
): Promise<void> {
  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tableBlock } = findTable(configObj, tableName);

  const indexesProp = tableBlock.getProperty('indexes') as PropertyAssignment | undefined;
  if (!indexesProp) throw new Error(`Table '${tableName}' has no indexes.`);

  const arr = indexesProp.getInitializerIfKindOrThrow(SyntaxKind.ArrayLiteralExpression);
  const elements = arr.getElements();
  if (indexIdx < 0 || indexIdx >= elements.length) {
    throw new Error(`Index position ${indexIdx} out of range (0-${elements.length - 1}).`);
  }
  arr.removeElement(indexIdx);

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Set FTS (Full-Text Search) fields for a table.
 * Pass empty array to remove FTS.
 */
export async function setFts(
  opts: ConfigEditorOptions,
  tableName: string,
  fields: string[],
): Promise<void> {
  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  const { tableBlock } = findTable(configObj, tableName);

  const ftsProp = tableBlock.getProperty('fts') as PropertyAssignment | undefined;

  if (fields.length === 0) {
    // Remove FTS
    if (ftsProp) ftsProp.remove();
  } else {
    const ftsStr = `[${fields.map(quoteString).join(', ')}]`;
    if (ftsProp) {
      ftsProp.setInitializer(ftsStr);
    } else {
      tableBlock.addPropertyAssignment({
        name: 'fts',
        initializer: ftsStr,
      });
    }
  }

  saveWithBackup(opts, sourceFile, formatting);
}
