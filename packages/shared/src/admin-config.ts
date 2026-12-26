import {
  FORBIDDEN_OBJECT_KEYS,
  STRIPPED_FUNCTION_MARKER,
  resolveDatabaseTables,
  type FlareBaseConfig,
  type LocalizedString,
  type TableConfig,
} from "./config-types.js";
import type { ActorAdminContext } from "./functions-config.js";

export const ADMIN_MENU_ICONS = [
  'tables',
  'users',
  'storage',
  'functions',
  'push',
  'analytics',
  'events',
  'logs',
  'live',
  'email',
  'settings',
  'apiDocs',
  'folder',
  'fileText',
  'shoppingBag',
  'tag',
  'calendar',
  'inbox',
  'list',
  'star',
] as const;
export type AdminMenuIcon = (typeof ADMIN_MENU_ICONS)[number];

export const ADMIN_BUILTIN_SECTIONS = [
  'auth',
  'database',
  'storage',
  'functions',
  'push',
  'analytics',
  'monitoring',
  'system',
] as const;
export type AdminBuiltinSection = (typeof ADMIN_BUILTIN_SECTIONS)[number];

export const ADMIN_TABLE_TABS = ['records', 'schema', 'rules', 'sdk'] as const;
export type AdminTableTab = (typeof ADMIN_TABLE_TABS)[number];

export const ADMIN_COLUMN_FORMATS = [
  'text',
  'badge',
  'date',
  'datetime',
  'currency',
  'link',
  'image',
  'code',
  'masked',
  'json',
  'boolean',
] as const;
export type AdminColumnFormat = (typeof ADMIN_COLUMN_FORMATS)[number];

export const ADMIN_BADGE_TONES = [
  'neutral',
  'info',
  'success',
  'warning',
  'danger',
] as const;
export type AdminBadgeTone = (typeof ADMIN_BADGE_TONES)[number];

export const ADMIN_FIELD_WIDGETS = [
  'input',
  'textarea',
  'select',
  'json',
  'datetime',
  'number',
  'boolean',
] as const;
export type AdminFieldWidget = (typeof ADMIN_FIELD_WIDGETS)[number];

export const ADMIN_ACTION_SCOPES = ['row', 'bulk', 'page'] as const;
export type AdminActionScope = (typeof ADMIN_ACTION_SCOPES)[number];

export const ADMIN_ACTION_VARIANTS = ['default', 'primary', 'danger'] as const;
export type AdminActionVariant = (typeof ADMIN_ACTION_VARIANTS)[number];

export const ADMIN_ACTION_FIELD_TYPES = [
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'json',
] as const;
export type AdminActionFieldType = (typeof ADMIN_ACTION_FIELD_TYPES)[number];

export const ADMIN_FILTER_TYPES = ['select', 'boolean', 'text', 'number'] as const;
export type AdminFilterType = (typeof ADMIN_FILTER_TYPES)[number];

export const ADMIN_FILTER_OPERATORS = ['==', '!=', '>', '>=', '<', '<=', 'contains'] as const;
export type AdminFilterOperator = (typeof ADMIN_FILTER_OPERATORS)[number];

export type AdminFilterScalar = string | number | boolean | null;
export type AdminFilterTuple = [string, string, AdminFilterScalar | AdminFilterScalar[]];

export interface AdminTableOperations {
  create?: boolean;
  update?: boolean;
  delete?: boolean;
  import?: boolean;
  export?: boolean;
  duplicate?: boolean;
}

export interface ResolvedAdminTableOperations {
  create: boolean;
  update: boolean;
  delete: boolean;
  import: boolean;
  export: boolean;
  duplicate: boolean;
}

export interface AdminColumnConfig {
  field: string;
  label?: LocalizedString;
  width?: number;
  hidden?: boolean;
  hideInForm?: boolean;
  readonly?: boolean;
  format?: AdminColumnFormat;
  badgeColors?: Record<string, AdminBadgeTone>;
  currency?: string;
  widget?: AdminFieldWidget;
  placeholder?: LocalizedString;
  helpText?: LocalizedString;
}

export type AdminFieldFilterOption =
  | string
  | { label: LocalizedString; value: string | number | boolean };

export interface ResolvedAdminFieldFilterOption {
  label: LocalizedString;
  value: string | number | boolean;
}

export interface AdminFieldFilterConfig {
  field: string;
  label?: LocalizedString;
  type?: AdminFilterType;
  operator?: AdminFilterOperator;
  options?: AdminFieldFilterOption[];
}

export interface ResolvedAdminFieldFilterConfig {
  field: string;
  label: LocalizedString;
  type: AdminFilterType;
  operator: AdminFilterOperator;
  options?: ResolvedAdminFieldFilterOption[];
}

export interface AdminSortConfig {
  field: string;
  direction?: 'asc' | 'desc';
}

export interface ResolvedAdminSortConfig {
  field: string;
  direction: 'asc' | 'desc';
}

export interface AdminPresetViewConfig {
  id: string;
  label: LocalizedString;
  filter?: AdminFilterTuple[];
  sort?: AdminSortConfig;
}

export interface ResolvedAdminPresetViewConfig {
  id: string;
  label: LocalizedString;
  filter?: AdminFilterTuple[];
  sort?: ResolvedAdminSortConfig;
}

export interface AdminActionFieldConfig {
  name: string;
  label?: LocalizedString;
  type?: AdminActionFieldType;
  required?: boolean;
  placeholder?: LocalizedString;
  defaultValue?: string | number | boolean | Record<string, unknown> | unknown[];
  options?: AdminFieldFilterOption[];
}

export interface ResolvedAdminActionFieldConfig {
  name: string;
  label: LocalizedString;
  type: AdminActionFieldType;
  required?: boolean;
  placeholder?: LocalizedString;
  defaultValue?: string | number | boolean | Record<string, unknown> | unknown[];
  options?: ResolvedAdminFieldFilterOption[];
}

export interface AdminActionCondition {
  field: string;
  equals?: AdminFilterScalar;
  notEquals?: AdminFilterScalar;
  in?: AdminFilterScalar[];
}

export interface AdminActionConfirm {
  title: LocalizedString;
  message?: LocalizedString;
  confirmLabel?: LocalizedString;
}

export interface AdminActionResult {
  message?: LocalizedString;
  refresh?: boolean;
  redirectUrl?: string;
  data?: unknown;
}

export interface AdminMenuRuntimeContext {
  readonly menuId: string;
  readonly table?: string;
  readonly locale?: string;
  readonly adminUser: { id: string | null };
  readonly admin: ActorAdminContext;
  readonly storage?: Record<string, unknown>;
  readonly env: Record<string, unknown>;
  readonly request: Request;
  waitUntil(promise: Promise<unknown>): void;
}

export interface AdminActionHandlerContext extends AdminMenuRuntimeContext {
  readonly actionId: string;
  readonly scope: AdminActionScope;
  readonly ids: string[];
  readonly rows: Record<string, unknown>[];
  readonly id?: string;
  readonly row?: Record<string, unknown>;
  readonly input: Record<string, unknown>;
}

export interface AdminActionConfig {
  id: string;
  label: LocalizedString;
  scope?: AdminActionScope;
  icon?: AdminMenuIcon;
  variant?: AdminActionVariant;
  confirm?: AdminActionConfirm;
  fields?: AdminActionFieldConfig[];
  when?: AdminActionCondition;
  handler?: (ctx: AdminActionHandlerContext) => Promise<AdminActionResult | void> | AdminActionResult | void;
  href?: string;
  openInNewTab?: boolean;
}

export interface ResolvedAdminActionConfig {
  id: string;
  label: LocalizedString;
  scope: AdminActionScope;
  icon?: AdminMenuIcon;
  variant: AdminActionVariant;
  confirm?: AdminActionConfirm;
  fields?: ResolvedAdminActionFieldConfig[];
  when?: AdminActionCondition;
  hasHandler: boolean;
  href?: string;
  openInNewTab?: boolean;
}

export interface AdminCrudListParams {
  limit: number;
  offset: number;
  search?: string;
  sort?: string;
  filter?: AdminFilterTuple[];
  orFilter?: AdminFilterTuple[];
  includeTotal?: boolean;
  query: Record<string, string>;
}

export interface AdminCrudListResult {
  items: Record<string, unknown>[];
  total?: number | null;
  hasMore?: boolean;
}

export interface AdminTableCrudHandlers {
  list?: (
    ctx: AdminMenuRuntimeContext,
    params: AdminCrudListParams,
    defaultList: () => Promise<AdminCrudListResult>,
  ) => Promise<AdminCrudListResult> | AdminCrudListResult;
  create?: (
    ctx: AdminMenuRuntimeContext,
    data: Record<string, unknown>,
    defaultCreate: (override?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  update?: (
    ctx: AdminMenuRuntimeContext,
    id: string,
    data: Record<string, unknown>,
    defaultUpdate: (override?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  delete?: (
    ctx: AdminMenuRuntimeContext,
    id: string,
    defaultDelete: () => Promise<{ deleted: boolean } | void>,
  ) => Promise<{ deleted: boolean } | void> | { deleted: boolean } | void;
}

export interface AdminUiMountConfig {
  module?: string;
  tag?: string;
  iframeSrc?: string;
  props?: Record<string, unknown>;
}

export interface AdminCustomTabConfig extends AdminUiMountConfig {
  id: string;
  label: LocalizedString;
}

export interface AdminTableSlotsConfig {
  header?: AdminUiMountConfig;
  detailFooter?: AdminUiMountConfig;
}

export interface AdminTableMenuItem {
  kind?: 'table';
  /** Unique menu identifier (defaults to `table`). */
  id?: string;
  /** Business or plugin table name declared in database.tables or plugins. */
  table: string;
  /** Optional display label in the top-level sidebar. Defaults to the table name. */
  label?: LocalizedString;
  /** Optional sidebar section title. Items sharing a section are grouped in order of first appearance. Mutually exclusive with `builtinSection`. */
  section?: LocalizedString;
  /** Optional built-in sidebar section id to append this menu item to. Mutually exclusive with `section`. */
  builtinSection?: AdminBuiltinSection;
  /** Optional built-in icon identifier. Defaults to 'tables'. */
  icon?: AdminMenuIcon;
  /** Optional tabs visible on the top-level collection page. Defaults to ['records']. */
  tabs?: AdminTableTab[];
  /** Declarative CRUD/import/export/duplicate flags enforced in both UI and /admin/api. */
  operations?: AdminTableOperations;
  /** Declarative column order, labels, widths, formatting, and form widget overrides. */
  columns?: AdminColumnConfig[];
  /** When true, hide schema fields not explicitly listed in `columns`. */
  hideUnspecifiedColumns?: boolean;
  /** Quick filter controls rendered above the table grid. */
  filters?: AdminFieldFilterConfig[];
  /** Preset view tabs with built-in filters and sort order. */
  views?: AdminPresetViewConfig[];
  /** Default sort order for records queries. */
  defaultSort?: AdminSortConfig;
  /** Default page size (1..500). */
  pageSize?: number;
  /** Custom row, bulk, and page actions backed by server handlers or links. */
  actions?: AdminActionConfig[];
  /** Additional tabs mounted via Web Component modules or sandboxed iframes. */
  customTabs?: AdminCustomTabConfig[];
  /** Extension slots inside the collection view and row detail drawer. */
  slots?: AdminTableSlotsConfig;
  /** Optional server-side CRUD handler overrides scoped to this menu item. */
  handlers?: AdminTableCrudHandlers;
}

export interface AdminPageMenuItem extends AdminUiMountConfig {
  kind: 'page';
  id: string;
  label: LocalizedString;
  /** Optional sidebar section title. Mutually exclusive with `builtinSection`. */
  section?: LocalizedString;
  /** Optional built-in sidebar section id to append this menu item to. Mutually exclusive with `section`. */
  builtinSection?: AdminBuiltinSection;
  icon?: AdminMenuIcon;
  actions?: AdminActionConfig[];
}

export interface AdminLinkMenuItem {
  kind: 'link';
  id?: string;
  label: LocalizedString;
  href: string;
  /** Optional sidebar section title. Mutually exclusive with `builtinSection`. */
  section?: LocalizedString;
  /** Optional built-in sidebar section id to append this menu item to. Mutually exclusive with `section`. */
  builtinSection?: AdminBuiltinSection;
  icon?: AdminMenuIcon;
  openInNewTab?: boolean;
}

export type AdminMenuItem = AdminTableMenuItem | AdminPageMenuItem | AdminLinkMenuItem;

export interface ResolvedAdminTableMenuItem {
  kind: 'table';
  id: string;
  table: string;
  label: LocalizedString;
  section?: LocalizedString;
  builtinSection?: AdminBuiltinSection;
  icon: AdminMenuIcon;
  tabs: AdminTableTab[];
  operations: ResolvedAdminTableOperations;
  columns?: AdminColumnConfig[];
  hideUnspecifiedColumns?: boolean;
  filters?: ResolvedAdminFieldFilterConfig[];
  views?: ResolvedAdminPresetViewConfig[];
  defaultSort?: ResolvedAdminSortConfig;
  pageSize?: number;
  actions?: ResolvedAdminActionConfig[];
  customTabs?: AdminCustomTabConfig[];
  slots?: AdminTableSlotsConfig;
}

export interface ResolvedAdminPageMenuItem extends AdminUiMountConfig {
  kind: 'page';
  id: string;
  label: LocalizedString;
  section?: LocalizedString;
  builtinSection?: AdminBuiltinSection;
  icon: AdminMenuIcon;
  actions?: ResolvedAdminActionConfig[];
}

export interface ResolvedAdminLinkMenuItem {
  kind: 'link';
  id: string;
  label: LocalizedString;
  href: string;
  section?: LocalizedString;
  builtinSection?: AdminBuiltinSection;
  icon: AdminMenuIcon;
  openInNewTab?: boolean;
}

export type ResolvedAdminMenuItem =
  | ResolvedAdminTableMenuItem
  | ResolvedAdminPageMenuItem
  | ResolvedAdminLinkMenuItem;

export const BUILTIN_ADMIN_LOCALES = ['en', 'zh-CN'] as const;
export type BuiltinAdminLocale = (typeof BUILTIN_ADMIN_LOCALES)[number];

export interface AdminI18nConfig {
  /** Optional default locale when user has no saved preference. If omitted, follows browser navigator.language. */
  defaultLocale?: string;
  /** Optional list of enabled locales shown in the Dashboard switcher. Defaults to ['en', 'zh-CN'] plus keys in messages. */
  locales?: string[];
  /** Optional per-locale dictionary overriding built-in keys or providing custom business keys. */
  messages?: Record<string, Record<string, string>>;
}

export interface ResolvedAdminI18nConfig {
  defaultLocale?: string;
  locales: string[];
  messages: Record<string, Record<string, string>>;
}

export interface AdminExtensionsConfig {
  /** Directory containing built static JS/Web Component extension modules. */
  directory: string;
  /** Optional list of relative `.js`/`.mjs` entry modules to verify and preload. */
  modules?: string[];
}

export interface ResolvedAdminExtensionsConfig {
  enabled: boolean;
  basePath: string;
  directory?: string;
  modules: string[];
}

export interface AdminConfig {
  /** Enable or disable built-in Admin Dashboard routes (/admin and /admin/api/*). Default: true. */
  enabled?: boolean;
  /** Optional business/plugin tables, custom pages, and links registered as top-level sidebar menu items. */
  menu?: AdminMenuItem[];
  /** Optional static JS/Web Component extension assets served under /admin/extensions/. */
  extensions?: AdminExtensionsConfig;
  /** Optional Dashboard & business menu internationalization configuration. */
  i18n?: AdminI18nConfig;
}

const ADMIN_MENU_ICON_SET = new Set<string>(ADMIN_MENU_ICONS);
const ADMIN_BUILTIN_SECTION_SET = new Set<string>(ADMIN_BUILTIN_SECTIONS);
const ADMIN_TABLE_TAB_SET = new Set<string>(ADMIN_TABLE_TABS);
const ADMIN_COLUMN_FORMAT_SET = new Set<string>(ADMIN_COLUMN_FORMATS);
const ADMIN_BADGE_TONE_SET = new Set<string>(ADMIN_BADGE_TONES);
const ADMIN_FIELD_WIDGET_SET = new Set<string>(ADMIN_FIELD_WIDGETS);
const ADMIN_ACTION_SCOPE_SET = new Set<string>(ADMIN_ACTION_SCOPES);
const ADMIN_ACTION_VARIANT_SET = new Set<string>(ADMIN_ACTION_VARIANTS);
const ADMIN_ACTION_FIELD_TYPE_SET = new Set<string>(ADMIN_ACTION_FIELD_TYPES);
const ADMIN_FILTER_TYPE_SET = new Set<string>(ADMIN_FILTER_TYPES);
const ADMIN_FILTER_OPERATOR_SET = new Set<string>(ADMIN_FILTER_OPERATORS);
const ADMIN_OPERATION_KEYS = ['create', 'update', 'delete', 'import', 'export', 'duplicate'] as const;
const ADMIN_HANDLER_KEYS = ['list', 'create', 'update', 'delete'] as const;
const ADMIN_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ADMIN_LOCALE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const ADMIN_CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;
const ADMIN_MODULE_PATH_PATTERN = /^[a-zA-Z0-9._/-]+\.m?js$/;

const DEFAULT_ADMIN_TABLE_OPERATIONS: ResolvedAdminTableOperations = {
  create: true,
  update: true,
  delete: true,
  import: true,
  export: true,
  duplicate: false,
};

function isAdminFunctionLike(value: unknown): boolean {
  return typeof value === 'function' || value === STRIPPED_FUNCTION_MARKER;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateAdminLocaleCode(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || !ADMIN_LOCALE_PATTERN.test(value.trim())) {
    throw new Error(`${fieldPath} must be a valid locale tag (e.g. 'en', 'zh-CN').`);
  }
  return value.trim();
}


function lookupLocalizedCandidate(map: Record<string, string>, candidate: string): string | undefined {
  const lower = candidate.toLowerCase();
  const aliases = [candidate];
  if (lower === 'zh-cn' || lower === 'zh-sg' || lower === 'zh-hans' || lower.startsWith('zh-hans-')) {
    aliases.push('zh-CN', 'zh-cn', 'zh-Hans', 'zh');
  } else if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower === 'zh-hant' || lower.startsWith('zh-hant-')) {
    aliases.push('zh-TW', 'zh-Hant', 'zh-HK');
  } else if (lower === 'zh') {
    aliases.push('zh-CN', 'zh-cn', 'zh-Hans');
  }
  const base = candidate.split(/[-_]/)[0];
  if (base && base !== candidate) aliases.push(base);

  for (const key of aliases) {
    if (Object.hasOwn(map, key) && typeof map[key] === 'string' && map[key].length > 0) {
      return map[key];
    }
    const keyLower = key.toLowerCase();
    for (const [entryKey, entryVal] of Object.entries(map)) {
      if (entryKey.toLowerCase() === keyLower && typeof entryVal === 'string' && entryVal.length > 0) {
        return entryVal;
      }
    }
  }
  return undefined;
}

export function resolveLocalizedString(
  value: LocalizedString | null | undefined,
  locale: string,
  fallbackLocale?: string,
): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;

  const fromLocale = lookupLocalizedCandidate(value, locale);
  if (fromLocale !== undefined) return fromLocale;
  if (fallbackLocale) {
    const fromFallback = lookupLocalizedCandidate(value, fallbackLocale);
    if (fromFallback !== undefined) return fromFallback;
  }
  const fromEn = lookupLocalizedCandidate(value, 'en');
  if (fromEn !== undefined) return fromEn;

  for (const entryVal of Object.values(value)) {
    if (typeof entryVal === 'string' && entryVal.length > 0) return entryVal;
  }
  return undefined;
}

export function resolveAdminI18n(config: FlareBaseConfig): ResolvedAdminI18nConfig {
  const raw = config.admin?.i18n;
  if (raw === undefined) {
    return { locales: [...BUILTIN_ADMIN_LOCALES], messages: {} };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('admin.i18n must be an object.');
  }

  const defaultLocale = raw.defaultLocale !== undefined
    ? validateAdminLocaleCode(raw.defaultLocale, 'admin.i18n.defaultLocale')
    : undefined;

  const messages: Record<string, Record<string, string>> = {};
  if (raw.messages !== undefined) {
    if (!raw.messages || typeof raw.messages !== 'object' || Array.isArray(raw.messages)) {
      throw new Error('admin.i18n.messages must be an object keyed by locale.');
    }
    for (const [localeKey, dict] of Object.entries(raw.messages)) {
      const validLocale = validateAdminLocaleCode(localeKey, `admin.i18n.messages['${localeKey}']`);
      if (!dict || typeof dict !== 'object' || Array.isArray(dict)) {
        throw new Error(`admin.i18n.messages['${localeKey}'] must be an object of key-value strings.`);
      }
      const cleanDict: Record<string, string> = {};
      for (const [msgKey, msgVal] of Object.entries(dict)) {
        if (!msgKey.trim() || hasControlChar(msgKey) || FORBIDDEN_OBJECT_KEYS.has(msgKey)) {
          throw new Error(`admin.i18n.messages['${localeKey}'] contains an invalid message key.`);
        }
        if (typeof msgVal !== 'string' || hasControlChar(msgVal) || msgVal.length > 2000) {
          throw new Error(`admin.i18n.messages['${localeKey}']['${msgKey}'] must be a string up to 2000 characters without control characters.`);
        }
        cleanDict[msgKey] = msgVal;
      }
      messages[validLocale] = cleanDict;
    }
  }

  const locales: string[] = [];
  const seen = new Set<string>();
  const addLocale = (code: string) => {
    const lower = code.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    locales.push(code);
  };

  if (raw.locales !== undefined) {
    if (!Array.isArray(raw.locales) || raw.locales.length === 0) {
      throw new Error('admin.i18n.locales must be a non-empty array.');
    }
    for (let i = 0; i < raw.locales.length; i += 1) {
      addLocale(validateAdminLocaleCode(raw.locales[i], `admin.i18n.locales[${i}]`));
    }
    if (defaultLocale) addLocale(defaultLocale);
  } else {
    for (const builtIn of BUILTIN_ADMIN_LOCALES) addLocale(builtIn);
    if (defaultLocale) addLocale(defaultLocale);
    for (const msgLocale of Object.keys(messages)) addLocale(msgLocale);
  }

  return {
    ...(defaultLocale !== undefined ? { defaultLocale } : {}),
    locales,
    messages,
  };
}

function validateAdminSingleText(value: unknown, fieldPath: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldPath} must be a string.`);
  }
  if (hasControlChar(value)) {
    throw new Error(`${fieldPath} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxLength) {
    throw new Error(`${fieldPath} must be between 1 and ${maxLength} characters.`);
  }
  return trimmed;
}

function validateAdminMenuText(value: unknown, fieldPath: string, maxLength = 40): LocalizedString {
  if (typeof value === 'string') {
    return validateAdminSingleText(value, fieldPath, maxLength);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      throw new Error(`${fieldPath} must be a non-empty string or locale map.`);
    }
    const localized: Record<string, string> = {};
    for (const [localeKey, textVal] of entries) {
      const validLocale = validateAdminLocaleCode(localeKey, `${fieldPath}['${localeKey}']`);
      localized[validLocale] = validateAdminSingleText(textVal, `${fieldPath}['${localeKey}']`, maxLength);
    }
    return localized;
  }
  throw new Error(`${fieldPath} must be a string or locale map.`);
}

function validateAdminSlug(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || !ADMIN_SLUG_PATTERN.test(value)) {
    throw new Error(`${fieldPath} must match ${ADMIN_SLUG_PATTERN.source}.`);
  }
  return value;
}

export function validateAdminSafeUrl(
  value: unknown,
  fieldPath: string,
  options: { iframe?: boolean } = {},
): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldPath} must be a string.`);
  }
  if (hasControlChar(value)) {
    throw new Error(`${fieldPath} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${fieldPath} must be a non-empty URL.`);
  }
  if (trimmed.includes('\\')) {
    throw new Error(`${fieldPath} must not contain backslashes.`);
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      throw new Error(`${fieldPath} must not use protocol-relative URLs.`);
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldPath} must be a valid relative '/' path or HTTP(S) URL.`);
  }
  if (options.iframe) {
    if (parsed.protocol === 'https:') return trimmed;
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return trimmed;
    }
    throw new Error(`${fieldPath} must be a relative '/' path, https:// URL, or localhost http:// URL.`);
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    return trimmed;
  }
  throw new Error(`${fieldPath} must start with '/', 'https://', or 'http://'.`);
}

function validateAdminExtensionModulePath(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new Error(`${fieldPath} must be a non-empty relative JS/MJS module path.`);
  }
  if (hasControlChar(value) || value.includes('\\') || value.includes('?') || value.includes('#')) {
    throw new Error(`${fieldPath} contains disallowed characters.`);
  }
  if (value.startsWith('/')) {
    throw new Error(`${fieldPath} must be a relative path without a leading '/'.`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${fieldPath} must not contain empty, '.', or '..' path segments.`);
  }
  if (!ADMIN_MODULE_PATH_PATTERN.test(value)) {
    throw new Error(`${fieldPath} must be a valid relative '.js' or '.mjs' path.`);
  }
  return value;
}

function validateAdminCustomElementTag(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string' || !ADMIN_CUSTOM_ELEMENT_TAG_PATTERN.test(value)) {
    throw new Error(`${fieldPath} must be a valid lowercase custom element tag containing a hyphen.`);
  }
  return value;
}

function validateAdminFilterScalar(value: unknown): value is AdminFilterScalar {
  return value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value));
}

const ALLOWED_ADMIN_FILTER_OPERATORS = new Set([
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'contains',
  'contains-any',
  'in',
  'not in',
  'not-in',
]);

function validateAdminFilterTuples(value: unknown, fieldPath: string): AdminFilterTuple[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an array of [field, operator, value] tuples.`);
  }
  const tuples: AdminFilterTuple[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const tuple = value[i];
    const tuplePath = `${fieldPath}[${i}]`;
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      throw new Error(`${tuplePath} must be a [field, operator, value] tuple.`);
    }
    const [field, operator, operand] = tuple;
    if (typeof field !== 'string' || field.trim().length === 0 || hasControlChar(field) || FORBIDDEN_OBJECT_KEYS.has(field)) {
      throw new Error(`${tuplePath}[0] must be a non-empty valid field name.`);
    }
    if (typeof operator !== 'string' || !ALLOWED_ADMIN_FILTER_OPERATORS.has(operator)) {
      throw new Error(`${tuplePath}[1] must be a supported filter operator.`);
    }
    const isArrayOp = operator === 'in' || operator === 'not in' || operator === 'not-in' || operator === 'contains-any';
    if (isArrayOp) {
      if (!Array.isArray(operand) || !operand.every(validateAdminFilterScalar)) {
        throw new Error(`${tuplePath}[2] must be an array of scalar values for operator '${operator}'.`);
      }
      tuples.push([field, operator, [...operand]]);
    } else {
      if (!validateAdminFilterScalar(operand)) {
        throw new Error(`${tuplePath}[2] must be a string, number, boolean, or null.`);
      }
      tuples.push([field, operator, operand]);
    }
  }
  return tuples;
}

function normalizeAdminFieldOptions(
  value: unknown,
  fieldPath: string,
): ResolvedAdminFieldFilterOption[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an array.`);
  }
  return value.map((option, idx) => {
    const optPath = `${fieldPath}[${idx}]`;
    if (typeof option === 'string') {
      const label = validateAdminMenuText(option, optPath, 80);
      return { label, value: option };
    }
    if (!option || typeof option !== 'object' || Array.isArray(option)) {
      throw new Error(`${optPath} must be a string or { label, value } object.`);
    }
    const raw = option as Record<string, unknown>;
    const label = validateAdminMenuText(raw.label, `${optPath}.label`, 80);
    const optValue = raw.value;
    if (
      typeof optValue !== 'string'
      && typeof optValue !== 'boolean'
      && !(typeof optValue === 'number' && Number.isFinite(optValue))
    ) {
      throw new Error(`${optPath}.value must be a string, number, or boolean.`);
    }
    return { label, value: optValue };
  });
}

function validateAdminSort(value: unknown, fieldPath: string): ResolvedAdminSortConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an object.`);
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.field !== 'string' || raw.field.trim().length === 0 || hasControlChar(raw.field)) {
    throw new Error(`${fieldPath}.field must be a non-empty string.`);
  }
  const direction = raw.direction ?? 'asc';
  if (direction !== 'asc' && direction !== 'desc') {
    throw new Error(`${fieldPath}.direction must be 'asc' or 'desc'.`);
  }
  return { field: raw.field.trim(), direction };
}

function resolveAdminUiMount(
  raw: Record<string, unknown>,
  fieldPath: string,
  hasExtensionsDir: boolean,
): AdminUiMountConfig {
  const hasTag = raw.tag !== undefined;
  const hasIframe = raw.iframeSrc !== undefined;
  const hasModule = raw.module !== undefined;
  if (!hasTag && !hasIframe) {
    throw new Error(`${fieldPath} must specify either 'tag' or 'iframeSrc'.`);
  }
  if (hasTag && hasIframe) {
    throw new Error(`${fieldPath} cannot specify both 'tag' and 'iframeSrc'.`);
  }
  if (hasModule && !hasTag) {
    throw new Error(`${fieldPath}.module requires '${fieldPath}.tag'.`);
  }
  const result: AdminUiMountConfig = {};
  if (hasTag) {
    result.tag = validateAdminCustomElementTag(raw.tag, `${fieldPath}.tag`);
  }
  if (hasModule) {
    if (!hasExtensionsDir) {
      throw new Error(`${fieldPath}.module requires admin.extensions.directory to be configured.`);
    }
    result.module = validateAdminExtensionModulePath(raw.module, `${fieldPath}.module`);
  }
  if (hasIframe) {
    result.iframeSrc = validateAdminSafeUrl(raw.iframeSrc, `${fieldPath}.iframeSrc`, { iframe: true });
  }
  if (raw.props !== undefined) {
    if (!raw.props || typeof raw.props !== 'object' || Array.isArray(raw.props)) {
      throw new Error(`${fieldPath}.props must be an object.`);
    }
    result.props = raw.props as Record<string, unknown>;
  }
  return result;
}

function resolveAdminActions(
  value: unknown,
  fieldPath: string,
  allowedScopes: readonly AdminActionScope[],
  defaultScope: AdminActionScope,
): ResolvedAdminActionConfig[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldPath} must be an array.`);
  }
  const allowedSet = new Set<string>(allowedScopes);
  const seenIds = new Set<string>();
  const resolved: ResolvedAdminActionConfig[] = [];

  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    const actionPath = `${fieldPath}[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${actionPath} must be an object.`);
    }
    const raw = entry as Record<string, unknown>;
    const id = validateAdminSlug(raw.id, `${actionPath}.id`);
    if (seenIds.has(id.toLowerCase())) {
      throw new Error(`${actionPath}.id '${id}' is duplicated.`);
    }
    seenIds.add(id.toLowerCase());

    const label = validateAdminMenuText(raw.label, `${actionPath}.label`);
    const scope = raw.scope ?? defaultScope;
    if (typeof scope !== 'string' || !ADMIN_ACTION_SCOPE_SET.has(scope) || !allowedSet.has(scope)) {
      throw new Error(`${actionPath}.scope must be one of: ${allowedScopes.join(', ')}.`);
    }

    let icon: AdminMenuIcon | undefined;
    if (raw.icon !== undefined) {
      if (typeof raw.icon !== 'string' || !ADMIN_MENU_ICON_SET.has(raw.icon)) {
        throw new Error(`${actionPath}.icon must be one of: ${ADMIN_MENU_ICONS.join(', ')}.`);
      }
      icon = raw.icon as AdminMenuIcon;
    }

    const variant = raw.variant ?? 'default';
    if (typeof variant !== 'string' || !ADMIN_ACTION_VARIANT_SET.has(variant)) {
      throw new Error(`${actionPath}.variant must be one of: ${ADMIN_ACTION_VARIANTS.join(', ')}.`);
    }

    const hasHandler = raw.handler !== undefined;
    const hasHref = raw.href !== undefined;
    if (hasHandler === hasHref) {
      throw new Error(`${actionPath} must specify exactly one of 'handler' or 'href'.`);
    }
    if (hasHandler && !isAdminFunctionLike(raw.handler)) {
      throw new Error(`${actionPath}.handler must be a function.`);
    }
    const href = hasHref ? validateAdminSafeUrl(raw.href, `${actionPath}.href`) : undefined;
    if (raw.openInNewTab !== undefined && typeof raw.openInNewTab !== 'boolean') {
      throw new Error(`${actionPath}.openInNewTab must be a boolean.`);
    }

    let confirm: AdminActionConfirm | undefined;
    if (raw.confirm !== undefined) {
      if (!raw.confirm || typeof raw.confirm !== 'object' || Array.isArray(raw.confirm)) {
        throw new Error(`${actionPath}.confirm must be an object.`);
      }
      const rawConfirm = raw.confirm as Record<string, unknown>;
      confirm = {
        title: validateAdminMenuText(rawConfirm.title, `${actionPath}.confirm.title`, 80),
        ...(rawConfirm.message !== undefined
          ? { message: validateAdminMenuText(rawConfirm.message, `${actionPath}.confirm.message`, 500) }
          : {}),
        ...(rawConfirm.confirmLabel !== undefined
          ? { confirmLabel: validateAdminMenuText(rawConfirm.confirmLabel, `${actionPath}.confirm.confirmLabel`, 40) }
          : {}),
      };
    }

    let fields: ResolvedAdminActionFieldConfig[] | undefined;
    if (raw.fields !== undefined) {
      if (!Array.isArray(raw.fields)) {
        throw new Error(`${actionPath}.fields must be an array.`);
      }
      const seenFields = new Set<string>();
      fields = raw.fields.map((fieldEntry, fi) => {
        const fPath = `${actionPath}.fields[${fi}]`;
        if (!fieldEntry || typeof fieldEntry !== 'object' || Array.isArray(fieldEntry)) {
          throw new Error(`${fPath} must be an object.`);
        }
        const rf = fieldEntry as Record<string, unknown>;
        if (typeof rf.name !== 'string' || rf.name.trim().length === 0 || hasControlChar(rf.name)) {
          throw new Error(`${fPath}.name must be a non-empty string.`);
        }
        const name = rf.name.trim();
        if (seenFields.has(name)) {
          throw new Error(`${fPath}.name '${name}' is duplicated.`);
        }
        seenFields.add(name);
        const fType = rf.type ?? 'text';
        if (typeof fType !== 'string' || !ADMIN_ACTION_FIELD_TYPE_SET.has(fType)) {
          throw new Error(`${fPath}.type must be one of: ${ADMIN_ACTION_FIELD_TYPES.join(', ')}.`);
        }
        if (rf.required !== undefined && typeof rf.required !== 'boolean') {
          throw new Error(`${fPath}.required must be a boolean.`);
        }
        const fLabel = rf.label === undefined
          ? name
          : validateAdminMenuText(rf.label, `${fPath}.label`, 60);
        const placeholder = rf.placeholder === undefined
          ? undefined
          : validateAdminMenuText(rf.placeholder, `${fPath}.placeholder`, 120);
        const options = rf.options === undefined
          ? undefined
          : normalizeAdminFieldOptions(rf.options, `${fPath}.options`);
        return {
          name,
          label: fLabel,
          type: fType as AdminActionFieldType,
          ...(rf.required !== undefined ? { required: rf.required } : {}),
          ...(placeholder !== undefined ? { placeholder } : {}),
          ...(rf.defaultValue !== undefined ? { defaultValue: rf.defaultValue as ResolvedAdminActionFieldConfig['defaultValue'] } : {}),
          ...(options !== undefined ? { options } : {}),
        };
      });
    }

    let when: AdminActionCondition | undefined;
    if (raw.when !== undefined) {
      if (!raw.when || typeof raw.when !== 'object' || Array.isArray(raw.when)) {
        throw new Error(`${actionPath}.when must be an object.`);
      }
      const rw = raw.when as Record<string, unknown>;
      if (typeof rw.field !== 'string' || rw.field.trim().length === 0 || hasControlChar(rw.field)) {
        throw new Error(`${actionPath}.when.field must be a non-empty string.`);
      }
      const hasEquals = Object.hasOwn(rw, 'equals');
      const hasNotEquals = Object.hasOwn(rw, 'notEquals');
      const hasIn = Object.hasOwn(rw, 'in');
      if (!hasEquals && !hasNotEquals && !hasIn) {
        throw new Error(`${actionPath}.when must specify at least one of 'equals', 'notEquals', or 'in'.`);
      }
      if (hasEquals && !validateAdminFilterScalar(rw.equals)) {
        throw new Error(`${actionPath}.when.equals must be a scalar value.`);
      }
      if (hasNotEquals && !validateAdminFilterScalar(rw.notEquals)) {
        throw new Error(`${actionPath}.when.notEquals must be a scalar value.`);
      }
      if (hasIn && (!Array.isArray(rw.in) || rw.in.length === 0 || !rw.in.every(validateAdminFilterScalar))) {
        throw new Error(`${actionPath}.when.in must be a non-empty array of scalar values.`);
      }
      when = {
        field: rw.field.trim(),
        ...(hasEquals ? { equals: rw.equals as AdminFilterScalar } : {}),
        ...(hasNotEquals ? { notEquals: rw.notEquals as AdminFilterScalar } : {}),
        ...(hasIn ? { in: [...(rw.in as AdminFilterScalar[])] } : {}),
      };
    }

    resolved.push({
      id,
      label,
      scope: scope as AdminActionScope,
      ...(icon !== undefined ? { icon } : {}),
      variant: variant as AdminActionVariant,
      ...(confirm !== undefined ? { confirm } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(when !== undefined ? { when } : {}),
      hasHandler,
      ...(href !== undefined ? { href } : {}),
      ...(raw.openInNewTab !== undefined ? { openInNewTab: raw.openInNewTab as boolean } : {}),
    });
  }

  return resolved;
}

export function resolveAdminExtensions(config: FlareBaseConfig): ResolvedAdminExtensionsConfig {
  if (config.admin === undefined) {
    return { enabled: false, basePath: '/admin/extensions', modules: [] };
  }
  if (!config.admin || typeof config.admin !== 'object' || Array.isArray(config.admin)) {
    throw new Error('admin must be an object.');
  }
  if (config.admin.enabled !== undefined && typeof config.admin.enabled !== 'boolean') {
    throw new Error('admin.enabled must be a boolean.');
  }
  const raw = config.admin.extensions;
  if (raw === undefined) {
    return { enabled: false, basePath: '/admin/extensions', modules: [] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('admin.extensions must be an object.');
  }
  if (typeof raw.directory !== 'string' || hasControlChar(raw.directory) || raw.directory.trim().length === 0) {
    throw new Error('admin.extensions.directory must be a non-empty string without control characters.');
  }
  const directory = raw.directory.trim();
  const modules: string[] = [];
  if (raw.modules !== undefined) {
    if (!Array.isArray(raw.modules)) {
      throw new Error('admin.extensions.modules must be an array.');
    }
    const seen = new Set<string>();
    for (let i = 0; i < raw.modules.length; i += 1) {
      const mod = validateAdminExtensionModulePath(raw.modules[i], `admin.extensions.modules[${i}]`);
      if (seen.has(mod)) {
        throw new Error(`admin.extensions.modules contains duplicate module '${mod}'.`);
      }
      seen.add(mod);
      modules.push(mod);
    }
  }
  return {
    enabled: true,
    basePath: '/admin/extensions',
    directory,
    modules,
  };
}

function resolveSingleAdminMenuItem(
  entry: unknown,
  itemPath: string,
  index: number,
  tables: Record<string, TableConfig>,
  hasExtensionsDir: boolean,
  defaultLinkIdPrefix = 'link',
): ResolvedAdminMenuItem {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${itemPath} must be an object.`);
  }
  const raw = entry as Record<string, unknown>;
  const kind = raw.kind ?? 'table';
  if (kind !== 'table' && kind !== 'page' && kind !== 'link') {
    throw new Error(`${itemPath}.kind must be 'table', 'page', or 'link'.`);
  }

  const validateIcon = (): AdminMenuIcon => {
    if (raw.icon === undefined) return 'tables';
    if (typeof raw.icon !== 'string' || !ADMIN_MENU_ICON_SET.has(raw.icon)) {
      throw new Error(`${itemPath}.icon must be one of: ${ADMIN_MENU_ICONS.join(', ')}.`);
    }
    return raw.icon as AdminMenuIcon;
  };
  const validateSectionPlacement = (): { section?: LocalizedString; builtinSection?: AdminBuiltinSection } => {
    const section = raw.section === undefined
      ? undefined
      : validateAdminMenuText(raw.section, `${itemPath}.section`);
    let builtinSection: AdminBuiltinSection | undefined;
    if (raw.builtinSection !== undefined) {
      if (typeof raw.builtinSection !== 'string' || !ADMIN_BUILTIN_SECTION_SET.has(raw.builtinSection)) {
        throw new Error(`${itemPath}.builtinSection must be one of: ${ADMIN_BUILTIN_SECTIONS.join(', ')}.`);
      }
      builtinSection = raw.builtinSection as AdminBuiltinSection;
    }
    if (section !== undefined && builtinSection !== undefined) {
      throw new Error(`${itemPath} cannot specify both 'section' and 'builtinSection'.`);
    }
    return {
      ...(section !== undefined ? { section } : {}),
      ...(builtinSection !== undefined ? { builtinSection } : {}),
    };
  };

  if (kind === 'link') {
    const id = raw.id === undefined
      ? `${defaultLinkIdPrefix}-${index}`
      : validateAdminSlug(raw.id, `${itemPath}.id`);
    const label = validateAdminMenuText(raw.label, `${itemPath}.label`);
    const href = validateAdminSafeUrl(raw.href, `${itemPath}.href`);
    if (raw.openInNewTab !== undefined && typeof raw.openInNewTab !== 'boolean') {
      throw new Error(`${itemPath}.openInNewTab must be a boolean.`);
    }
    const icon = validateIcon();
    const sectionPlacement = validateSectionPlacement();
    return {
      kind: 'link',
      id,
      label,
      href,
      ...sectionPlacement,
      icon,
      ...(raw.openInNewTab !== undefined ? { openInNewTab: raw.openInNewTab } : {}),
    };
  }

  if (kind === 'page') {
    const id = validateAdminSlug(raw.id, `${itemPath}.id`);
    const label = validateAdminMenuText(raw.label, `${itemPath}.label`);
    const icon = validateIcon();
    const sectionPlacement = validateSectionPlacement();
    const mount = resolveAdminUiMount(raw, itemPath, hasExtensionsDir);
    const actions = raw.actions === undefined
      ? undefined
      : resolveAdminActions(raw.actions, `${itemPath}.actions`, ['page'], 'page');
    return {
      kind: 'page',
      id,
      label,
      ...sectionPlacement,
      icon,
      ...mount,
      ...(actions !== undefined ? { actions } : {}),
    };
  }

  // kind === 'table'
  if (typeof raw.table !== 'string' || raw.table.length === 0 || raw.table.trim() !== raw.table) {
    throw new Error(`${itemPath}.table must be a non-empty table name without surrounding whitespace.`);
  }
  const table = raw.table;
  if (!Object.hasOwn(tables, table)) {
    throw new Error(`${itemPath}.table '${table}' is not declared in database.tables or plugins.`);
  }
  const id = raw.id === undefined ? table : validateAdminSlug(raw.id, `${itemPath}.id`);
  const label = raw.label === undefined
    ? table
    : validateAdminMenuText(raw.label, `${itemPath}.label`);
  const icon = validateIcon();
  const sectionPlacement = validateSectionPlacement();

  let tabs: AdminTableTab[] = ['records'];
  if (raw.tabs !== undefined) {
    if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) {
      throw new Error(`${itemPath}.tabs must be a non-empty array.`);
    }
    const seenTabs = new Set<string>();
    const nextTabs: AdminTableTab[] = [];
    for (let t = 0; t < raw.tabs.length; t += 1) {
      const tab = raw.tabs[t];
      if (typeof tab !== 'string' || !ADMIN_TABLE_TAB_SET.has(tab)) {
        throw new Error(`${itemPath}.tabs[${t}] must be one of: ${ADMIN_TABLE_TABS.join(', ')}.`);
      }
      if (seenTabs.has(tab)) {
        throw new Error(`${itemPath}.tabs contains duplicate tab '${tab}'.`);
      }
      seenTabs.add(tab);
      nextTabs.push(tab as AdminTableTab);
    }
    tabs = nextTabs;
  }

  const operations: ResolvedAdminTableOperations = { ...DEFAULT_ADMIN_TABLE_OPERATIONS };
  if (raw.operations !== undefined) {
    if (!raw.operations || typeof raw.operations !== 'object' || Array.isArray(raw.operations)) {
      throw new Error(`${itemPath}.operations must be an object.`);
    }
    const rawOps = raw.operations as Record<string, unknown>;
    const allowedOpSet = new Set<string>(ADMIN_OPERATION_KEYS);
    for (const [key, val] of Object.entries(rawOps)) {
      if (!allowedOpSet.has(key)) {
        throw new Error(`${itemPath}.operations.${key} is not a supported operation.`);
      }
      if (val !== undefined && typeof val !== 'boolean') {
        throw new Error(`${itemPath}.operations.${key} must be a boolean.`);
      }
      if (typeof val === 'boolean') {
        operations[key as keyof ResolvedAdminTableOperations] = val;
      }
    }
  }

  let columns: AdminColumnConfig[] | undefined;
  if (raw.columns !== undefined) {
    if (!Array.isArray(raw.columns)) {
      throw new Error(`${itemPath}.columns must be an array.`);
    }
    const seenCols = new Set<string>();
    columns = raw.columns.map((col, ci) => {
      const colPath = `${itemPath}.columns[${ci}]`;
      if (!col || typeof col !== 'object' || Array.isArray(col)) {
        throw new Error(`${colPath} must be an object.`);
      }
      const rc = col as Record<string, unknown>;
      if (typeof rc.field !== 'string' || rc.field.trim().length === 0 || hasControlChar(rc.field)) {
        throw new Error(`${colPath}.field must be a non-empty string.`);
      }
      const field = rc.field.trim();
      if (seenCols.has(field)) {
        throw new Error(`${colPath}.field '${field}' is duplicated.`);
      }
      seenCols.add(field);
      const nextCol: AdminColumnConfig = { field };
      if (rc.label !== undefined) nextCol.label = validateAdminMenuText(rc.label, `${colPath}.label`, 60);
      if (rc.width !== undefined) {
        if (typeof rc.width !== 'number' || !Number.isInteger(rc.width) || rc.width < 60 || rc.width > 800) {
          throw new Error(`${colPath}.width must be an integer between 60 and 800.`);
        }
        nextCol.width = rc.width;
      }
      for (const boolKey of ['hidden', 'hideInForm', 'readonly'] as const) {
        if (rc[boolKey] !== undefined) {
          if (typeof rc[boolKey] !== 'boolean') {
            throw new Error(`${colPath}.${boolKey} must be a boolean.`);
          }
          nextCol[boolKey] = rc[boolKey] as boolean;
        }
      }
      if (rc.format !== undefined) {
        if (typeof rc.format !== 'string' || !ADMIN_COLUMN_FORMAT_SET.has(rc.format)) {
          throw new Error(`${colPath}.format must be one of: ${ADMIN_COLUMN_FORMATS.join(', ')}.`);
        }
        nextCol.format = rc.format as AdminColumnFormat;
      }
      if (rc.badgeColors !== undefined) {
        if (!rc.badgeColors || typeof rc.badgeColors !== 'object' || Array.isArray(rc.badgeColors)) {
          throw new Error(`${colPath}.badgeColors must be an object mapping values to badge tones.`);
        }
        const badgeColors: Record<string, AdminBadgeTone> = {};
        for (const [k, tone] of Object.entries(rc.badgeColors as Record<string, unknown>)) {
          if (typeof tone !== 'string' || !ADMIN_BADGE_TONE_SET.has(tone)) {
            throw new Error(`${colPath}.badgeColors['${k}'] must be one of: ${ADMIN_BADGE_TONES.join(', ')}.`);
          }
          badgeColors[k] = tone as AdminBadgeTone;
        }
        nextCol.badgeColors = badgeColors;
      }
      if (rc.currency !== undefined) {
        nextCol.currency = validateAdminSingleText(rc.currency, `${colPath}.currency`, 10);
      }
      if (rc.widget !== undefined) {
        if (typeof rc.widget !== 'string' || !ADMIN_FIELD_WIDGET_SET.has(rc.widget)) {
          throw new Error(`${colPath}.widget must be one of: ${ADMIN_FIELD_WIDGETS.join(', ')}.`);
        }
        nextCol.widget = rc.widget as AdminFieldWidget;
      }
      if (rc.placeholder !== undefined) {
        nextCol.placeholder = validateAdminMenuText(rc.placeholder, `${colPath}.placeholder`, 120);
      }
      if (rc.helpText !== undefined) {
        nextCol.helpText = validateAdminMenuText(rc.helpText, `${colPath}.helpText`, 240);
      }
      return nextCol;
    });
  }

  if (raw.hideUnspecifiedColumns !== undefined && typeof raw.hideUnspecifiedColumns !== 'boolean') {
    throw new Error(`${itemPath}.hideUnspecifiedColumns must be a boolean.`);
  }

  let filters: ResolvedAdminFieldFilterConfig[] | undefined;
  if (raw.filters !== undefined) {
    if (!Array.isArray(raw.filters)) {
      throw new Error(`${itemPath}.filters must be an array.`);
    }
    filters = raw.filters.map((filter, fi) => {
      const fPath = `${itemPath}.filters[${fi}]`;
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
        throw new Error(`${fPath} must be an object.`);
      }
      const rf = filter as Record<string, unknown>;
      if (typeof rf.field !== 'string' || rf.field.trim().length === 0 || hasControlChar(rf.field)) {
        throw new Error(`${fPath}.field must be a non-empty string.`);
      }
      const field = rf.field.trim();
      const type = rf.type ?? 'text';
      if (typeof type !== 'string' || !ADMIN_FILTER_TYPE_SET.has(type)) {
        throw new Error(`${fPath}.type must be one of: ${ADMIN_FILTER_TYPES.join(', ')}.`);
      }
      const operator = rf.operator ?? (type === 'text' ? 'contains' : '==');
      if (typeof operator !== 'string' || !ADMIN_FILTER_OPERATOR_SET.has(operator)) {
        throw new Error(`${fPath}.operator must be one of: ${ADMIN_FILTER_OPERATORS.join(', ')}.`);
      }
      const fLabel = rf.label === undefined ? field : validateAdminMenuText(rf.label, `${fPath}.label`, 60);
      const options = rf.options === undefined
        ? undefined
        : normalizeAdminFieldOptions(rf.options, `${fPath}.options`);
      return {
        field,
        label: fLabel,
        type: type as AdminFilterType,
        operator: operator as AdminFilterOperator,
        ...(options !== undefined ? { options } : {}),
      };
    });
  }

  let views: ResolvedAdminPresetViewConfig[] | undefined;
  if (raw.views !== undefined) {
    if (!Array.isArray(raw.views)) {
      throw new Error(`${itemPath}.views must be an array.`);
    }
    const seenViews = new Set<string>();
    views = raw.views.map((view, vi) => {
      const vPath = `${itemPath}.views[${vi}]`;
      if (!view || typeof view !== 'object' || Array.isArray(view)) {
        throw new Error(`${vPath} must be an object.`);
      }
      const rv = view as Record<string, unknown>;
      const vId = validateAdminSlug(rv.id, `${vPath}.id`);
      if (seenViews.has(vId.toLowerCase())) {
        throw new Error(`${vPath}.id '${vId}' is duplicated.`);
      }
      seenViews.add(vId.toLowerCase());
      const vLabel = validateAdminMenuText(rv.label, `${vPath}.label`);
      const filter = rv.filter === undefined
        ? undefined
        : validateAdminFilterTuples(rv.filter, `${vPath}.filter`);
      const sort = rv.sort === undefined
        ? undefined
        : validateAdminSort(rv.sort, `${vPath}.sort`);
      return {
        id: vId,
        label: vLabel,
        ...(filter !== undefined ? { filter } : {}),
        ...(sort !== undefined ? { sort } : {}),
      };
    });
  }

  const defaultSort = raw.defaultSort === undefined
    ? undefined
    : validateAdminSort(raw.defaultSort, `${itemPath}.defaultSort`);

  let pageSize: number | undefined;
  if (raw.pageSize !== undefined) {
    if (typeof raw.pageSize !== 'number' || !Number.isInteger(raw.pageSize) || raw.pageSize < 1 || raw.pageSize > 500) {
      throw new Error(`${itemPath}.pageSize must be an integer between 1 and 500.`);
    }
    pageSize = raw.pageSize;
  }

  const actions = raw.actions === undefined
    ? undefined
    : resolveAdminActions(raw.actions, `${itemPath}.actions`, ADMIN_ACTION_SCOPES, 'row');

  let customTabs: AdminCustomTabConfig[] | undefined;
  if (raw.customTabs !== undefined) {
    if (!Array.isArray(raw.customTabs)) {
      throw new Error(`${itemPath}.customTabs must be an array.`);
    }
    const seenCustomTabs = new Set<string>();
    customTabs = raw.customTabs.map((tab, ti) => {
      const tPath = `${itemPath}.customTabs[${ti}]`;
      if (!tab || typeof tab !== 'object' || Array.isArray(tab)) {
        throw new Error(`${tPath} must be an object.`);
      }
      const rt = tab as Record<string, unknown>;
      const tId = validateAdminSlug(rt.id, `${tPath}.id`);
      if (ADMIN_TABLE_TAB_SET.has(tId.toLowerCase())) {
        throw new Error(`${tPath}.id '${tId}' collides with a built-in table tab.`);
      }
      if (seenCustomTabs.has(tId.toLowerCase())) {
        throw new Error(`${tPath}.id '${tId}' is duplicated.`);
      }
      seenCustomTabs.add(tId.toLowerCase());
      const tLabel = validateAdminMenuText(rt.label, `${tPath}.label`);
      const mount = resolveAdminUiMount(rt, tPath, hasExtensionsDir);
      return { id: tId, label: tLabel, ...mount };
    });
  }

  let slots: AdminTableSlotsConfig | undefined;
  if (raw.slots !== undefined) {
    if (!raw.slots || typeof raw.slots !== 'object' || Array.isArray(raw.slots)) {
      throw new Error(`${itemPath}.slots must be an object.`);
    }
    const rs = raw.slots as Record<string, unknown>;
    slots = {};
    for (const [slotName, slotValue] of Object.entries(rs)) {
      if (slotName !== 'header' && slotName !== 'detailFooter') {
        throw new Error(`${itemPath}.slots.${slotName} is not a supported slot.`);
      }
      if (slotValue === undefined) continue;
      if (!slotValue || typeof slotValue !== 'object' || Array.isArray(slotValue)) {
        throw new Error(`${itemPath}.slots.${slotName} must be an object.`);
      }
      slots[slotName] = resolveAdminUiMount(slotValue as Record<string, unknown>, `${itemPath}.slots.${slotName}`, hasExtensionsDir);
    }
  }

  if (raw.handlers !== undefined) {
    if (!raw.handlers || typeof raw.handlers !== 'object' || Array.isArray(raw.handlers)) {
      throw new Error(`${itemPath}.handlers must be an object.`);
    }
    const allowedHandlers = new Set<string>(ADMIN_HANDLER_KEYS);
    for (const [key, fn] of Object.entries(raw.handlers as Record<string, unknown>)) {
      if (!allowedHandlers.has(key)) {
        throw new Error(`${itemPath}.handlers.${key} is not a supported CRUD handler.`);
      }
      if (fn !== undefined && !isAdminFunctionLike(fn)) {
        throw new Error(`${itemPath}.handlers.${key} must be a function.`);
      }
    }
  }

  return {
    kind: 'table',
    id,
    table,
    label,
    ...sectionPlacement,
    icon,
    tabs,
    operations,
    ...(columns !== undefined ? { columns } : {}),
    ...(raw.hideUnspecifiedColumns !== undefined ? { hideUnspecifiedColumns: raw.hideUnspecifiedColumns as boolean } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(views !== undefined ? { views } : {}),
    ...(defaultSort !== undefined ? { defaultSort } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(actions !== undefined ? { actions } : {}),
    ...(customTabs !== undefined ? { customTabs } : {}),
    ...(slots !== undefined ? { slots } : {}),
  };
}

export function resolveAdminMenu(config: FlareBaseConfig): ResolvedAdminMenuItem[] {
  const extensions = resolveAdminExtensions(config);
  const appMenu = config.admin?.menu;
  if (appMenu !== undefined && !Array.isArray(appMenu)) {
    throw new Error('admin.menu must be an array.');
  }

  const tables = resolveDatabaseTables(config);
  const seenAppIds = new Set<string>();
  const seenPluginIds = new Set<string>();
  const resolved: ResolvedAdminMenuItem[] = [];

  const appEntries = appMenu ?? [];
  for (let i = 0; i < appEntries.length; i += 1) {
    const item = resolveSingleAdminMenuItem(
      appEntries[i],
      `admin.menu[${i}]`,
      i,
      tables,
      extensions.enabled,
    );
    const canonicalId = item.id.toLowerCase();
    if (seenAppIds.has(canonicalId)) {
      throw new Error(`admin.menu[${i}]: id '${item.id}' is already registered in admin.menu.`);
    }
    seenAppIds.add(canonicalId);
    resolved.push(item);
  }

  for (const plugin of config.plugins ?? []) {
    if (!plugin?.adminMenu) continue;
    if (!Array.isArray(plugin.adminMenu)) {
      throw new Error(`plugins['${plugin.name}'].adminMenu must be an array.`);
    }
    const pluginSlug = plugin.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin';
    for (let i = 0; i < plugin.adminMenu.length; i += 1) {
      const item = resolveSingleAdminMenuItem(
        plugin.adminMenu[i],
        `plugins['${plugin.name}'].adminMenu[${i}]`,
        i,
        tables,
        extensions.enabled,
        `plugin-${pluginSlug}-link`,
      );
      const canonicalId = item.id.toLowerCase();
      if (seenAppIds.has(canonicalId)) {
        // Explicit app config overrides plugin-contributed menu entries with the same id.
        continue;
      }
      if (seenPluginIds.has(canonicalId)) {
        throw new Error(`plugins['${plugin.name}'].adminMenu[${i}]: id '${item.id}' is already registered by another plugin.`);
      }
      seenPluginIds.add(canonicalId);
      resolved.push(item);
    }
  }

  return resolved;
}

export function validateAdminConfig(config: FlareBaseConfig): void {
  resolveAdminI18n(config);
  resolveAdminExtensions(config);
  resolveAdminMenu(config);
}
