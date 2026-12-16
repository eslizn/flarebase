import type { SchemaField } from './config.js';

// ─── Auto Fields ───

const AUTO_FIELDS: Record<string, SchemaField> = {
  id: { type: 'string', primaryKey: true },
  createdAt: { type: 'datetime' },
  updatedAt: { type: 'datetime', onUpdate: 'now' },
};

const AUTO_FIELD_NAMES_LOWER = new Set(
  Object.keys(AUTO_FIELDS).map((name) => name.toLowerCase()),
);

/**
 * Build the effective schema with auto fields injected.
 * AutoFields can be disabled by setting them to `false` in schema.
 * Type override of auto-fields is not supported — only `false` is allowed.
 * When schema is undefined (schemaless CRUD), returns auto-fields only.
 */
export function buildEffectiveSchema(
  userSchema?: Record<string, SchemaField | false>,
): Record<string, SchemaField> {
  const effective: Record<string, SchemaField> = {};

  // Schemaless: return auto-fields only
  if (!userSchema) {
    for (const [name, field] of Object.entries(AUTO_FIELDS)) {
      effective[name] = { ...field };
    }
    return effective;
  }

  // Inject auto fields — only `false` disables them, type override is blocked
  for (const [name, field] of Object.entries(AUTO_FIELDS)) {
    if (userSchema[name] === false) {
      continue; // Disabled
    }
    effective[name] = { ...field };
  }

  // Add user fields (excluding auto field names already handled, case-insensitively)
  for (const [name, field] of Object.entries(userSchema)) {
    if (AUTO_FIELD_NAMES_LOWER.has(name.toLowerCase())) continue; // Already handled above
    if (field === false) continue;
    effective[name] = field;
  }

  return effective;
}
