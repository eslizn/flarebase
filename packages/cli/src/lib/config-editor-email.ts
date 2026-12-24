import { SyntaxKind, type ObjectLiteralExpression, type PropertyAssignment } from 'ts-morph';
import {
  ensureNestedBlock,
  getNestedBlock,
  loadAndParse,
  quoteString,
  removeNestedProperty,
  saveWithBackup,
  type ConfigEditorOptions,
} from './config-editor-ast.js';

// ─── Email Config Editing ───

const VALID_EMAIL_TYPES = ['verification', 'passwordReset', 'magicLink', 'emailOtp', 'emailChange'] as const;
type EmailType = (typeof VALID_EMAIL_TYPES)[number];

function validateEmailType(type: string): asserts type is EmailType {
  if (!VALID_EMAIL_TYPES.includes(type as EmailType)) {
    throw new Error(`Invalid email type '${type}'. Must be one of: ${VALID_EMAIL_TYPES.join(', ')}`);
  }
}

/**
 * Set a custom email subject override in config.
 * Sets `email.subjects[type] = value`.
 * If value is empty string, removes the override instead.
 */
export async function setEmailSubject(
  opts: ConfigEditorOptions,
  type: string,
  value: string,
): Promise<void> {
  validateEmailType(type);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);

  if (!value) {
    // Remove the override
    removeNestedProperty(configObj, ['email', 'subjects'], type);
  } else {
    const subjectsBlock = ensureNestedBlock(configObj, ['email', 'subjects']);
    const existing = subjectsBlock.getProperty(type) as PropertyAssignment | undefined;
    const initializer = quoteString(value);
    if (existing) {
      existing.setInitializer(initializer);
    } else {
      subjectsBlock.addPropertyAssignment({
        name: type,
        initializer,
      });
    }
  }

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Set a custom email HTML template override in config.
 * Sets `email.templates[type] = \`...\``.
 * Uses backtick template literal for multi-line HTML.
 * If value is empty string, removes the override instead.
 */
export async function setEmailTemplate(
  opts: ConfigEditorOptions,
  type: string,
  value: string,
): Promise<void> {
  validateEmailType(type);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);

  if (!value) {
    // Remove the override
    removeNestedProperty(configObj, ['email', 'templates'], type);
  } else {
    const templatesBlock = ensureNestedBlock(configObj, ['email', 'templates']);
    const existing = templatesBlock.getProperty(type) as PropertyAssignment | undefined;
    // Escape backticks and ${} in user content for template literal safety
    const escaped = value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
    if (existing) {
      existing.setInitializer(`\`${escaped}\``);
    } else {
      templatesBlock.addPropertyAssignment({
        name: type,
        initializer: `\`${escaped}\``,
      });
    }
  }

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Remove email override(s) for a given type.
 * field: 'subject' | 'template' | 'both'
 */
export async function removeEmailOverride(
  opts: ConfigEditorOptions,
  type: string,
  field: 'subject' | 'template' | 'both',
): Promise<void> {
  validateEmailType(type);

  const { sourceFile, configObj, formatting } = loadAndParse(opts);

  if (field === 'subject' || field === 'both') {
    removeNestedProperty(configObj, ['email', 'subjects'], type);
  }
  if (field === 'template' || field === 'both') {
    removeNestedProperty(configObj, ['email', 'templates'], type);
  }

  saveWithBackup(opts, sourceFile, formatting);
}

// ─── Per-Locale Email Overrides (i18n) ───

/**
 * Set a per-locale email subject override.
 * Converts `email.subjects[type]` from string to `{ en: existingStr, [locale]: value }` if needed.
 */
export async function setEmailSubjectForLocale(
  opts: ConfigEditorOptions,
  type: string,
  locale: string,
  value: string,
): Promise<void> {
  validateEmailType(type);
  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  setLocalizedProperty(configObj, ['email', 'subjects'], type, locale, value, 'string');
  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Set a per-locale email template override.
 * Converts `email.templates[type]` from string to `{ en: existingStr, [locale]: value }` if needed.
 */
export async function setEmailTemplateForLocale(
  opts: ConfigEditorOptions,
  type: string,
  locale: string,
  value: string,
): Promise<void> {
  validateEmailType(type);
  const { sourceFile, configObj, formatting } = loadAndParse(opts);
  setLocalizedProperty(configObj, ['email', 'templates'], type, locale, value, 'template');
  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Remove a per-locale email override.
 * If the property is an object `{ en: '...', ko: '...' }`, removes the locale key.
 * If only one key remains after removal, simplifies to a plain string.
 * If no keys remain, removes the property entirely.
 */
export async function removeEmailOverrideForLocale(
  opts: ConfigEditorOptions,
  type: string,
  field: 'subject' | 'template',
  locale: string,
): Promise<void> {
  validateEmailType(type);
  const { sourceFile, configObj, formatting } = loadAndParse(opts);

  const section = field === 'subject' ? 'subjects' : 'templates';
  const parentBlock = getNestedBlock(configObj, ['email', section]);
  if (!parentBlock) return;

  const prop = parentBlock.getProperty(type) as PropertyAssignment | undefined;
  if (!prop) return;

  const init = prop.getInitializer();
  if (!init) return;

  // If it's an object literal, remove the locale key
  if (init.getKind() === SyntaxKind.ObjectLiteralExpression) {
    const obj = init as ObjectLiteralExpression;
    const localeProp = obj.getProperties().find((entry): entry is PropertyAssignment => {
      if (!entry.isKind(SyntaxKind.PropertyAssignment)) return false;
      const nameNode = entry.getNameNode();
      const entryName = nameNode.isKind(SyntaxKind.StringLiteral)
        ? nameNode.getLiteralValue()
        : entry.getName().replace(/['"]/g, '');
      return entryName === locale;
    });
    if (localeProp) {
      localeProp.remove();
    }

    // If object is now empty, remove the entire property
    if (obj.getProperties().length === 0) {
      removeNestedProperty(configObj, ['email', section], type);
    }
    // If only 'en' key remains, simplify to plain string
    else if (obj.getProperties().length === 1) {
      const remaining = obj.getProperties()[0] as PropertyAssignment;
      if (remaining.getName().replace(/['"]/g, '') === 'en') {
        const enValue = remaining.getInitializer()?.getText() ?? "''";
        prop.setInitializer(enValue);
      }
    }
  }
  // If it's a plain string and locale is 'en', remove entirely
  else if (locale === 'en') {
    removeNestedProperty(configObj, ['email', section], type);
  }

  saveWithBackup(opts, sourceFile, formatting);
}

/**
 * Set a locale key inside a potentially LocalizedString property.
 * If property is currently a string → convert to { en: existingStr, [locale]: newValue }.
 * If property is already an object → add/update the locale key.
 * If property doesn't exist → create { [locale]: newValue }.
 */
function setLocalizedProperty(
  configObj: ObjectLiteralExpression,
  parentPath: string[],
  key: string,
  locale: string,
  value: string,
  mode: 'string' | 'template',
): void {
  const parentBlock = ensureNestedBlock(configObj, parentPath);
  const prop = parentBlock.getProperty(key) as PropertyAssignment | undefined;

  const escapeValue = (v: string): string => {
    if (mode === 'template') {
      const escaped = v.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
      return `\`${escaped}\``;
    }
    return quoteString(v);
  };
  const formatLocaleKey = (keyName: string): string =>
    /^[$A-Za-z_][$\w]*$/.test(keyName) ? keyName : quoteString(keyName);
  const formattedLocale = formatLocaleKey(locale);

  if (!prop) {
    // Property doesn't exist — create as { [locale]: value }
    parentBlock.addPropertyAssignment({
      name: key,
      initializer: `{\n    ${formattedLocale}: ${escapeValue(value)},\n  }`,
    });
    return;
  }

  const init = prop.getInitializer();
  if (!init) return;

  // Already an object literal → add/update the locale key
  if (init.getKind() === SyntaxKind.ObjectLiteralExpression) {
    const obj = init as ObjectLiteralExpression;
    const localeProp = obj.getProperties().find((entry): entry is PropertyAssignment => {
      if (!entry.isKind(SyntaxKind.PropertyAssignment)) return false;
      const nameNode = entry.getNameNode();
      const entryName = nameNode.isKind(SyntaxKind.StringLiteral)
        ? nameNode.getLiteralValue()
        : entry.getName().replace(/['"]/g, '');
      return entryName === locale;
    });
    if (localeProp) {
      localeProp.setInitializer(escapeValue(value));
    } else {
      obj.addPropertyAssignment({
        name: formattedLocale,
        initializer: escapeValue(value),
      });
    }
    return;
  }

  // Currently a plain string/template literal → convert to object form
  const existingText = init.getText();
  if (locale === 'en') {
    // Replacing the en value: convert to { en: newValue }
    prop.setInitializer(`{\n    en: ${escapeValue(value)},\n  }`);
  } else {
    // Adding non-en locale: convert to { en: existingStr, [locale]: newValue }
    prop.setInitializer(`{\n    en: ${existingText},\n    ${formattedLocale}: ${escapeValue(value)},\n  }`);
  }
}
