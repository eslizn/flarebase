/**
 * Schema state store.
 *
 * Fetches the configured tables, top-level admin menu, and static extension metadata.
 */

import { writable, derived, get } from 'svelte/store';
import { api } from '#lib/api';
import { describeActionError } from '#lib/error-messages';
import type { SchemaField, IndexConfig } from '#lib/constants';
import { buildAdminRecordsPath } from '#lib/database-target';

import {
  ADMIN_BUILTIN_SECTIONS,
  isAdminBuiltinSection,
  type AdminBuiltinSection,
} from '#lib/admin-sections';
import {
  DEFAULT_ADMIN_I18N,
  applyServerI18n,
  type AdminI18nMeta,
  type LocalizedString,
} from '#lib/i18n';

export { ADMIN_BUILTIN_SECTIONS, isAdminBuiltinSection };
export type { AdminBuiltinSection };
export type { AdminI18nMeta, LocalizedString } from '#lib/i18n';
export { DEFAULT_ADMIN_I18N } from '#lib/i18n';

// ── Types ───────────────────────────────────────────────

export interface TableDef {
  managedByPlugin?: boolean;
  pluginName?: string;
  storage?: 'd1' | 'do';
  fields: Record<string, SchemaField>;
  indexes?: IndexConfig[];
  fts?: string[];
}

export type Schema = Record<string, TableDef>;

export type AdminTableTab = 'records' | 'schema' | 'rules' | 'sdk';
export type AdminColumnFormat =
  | 'text'
  | 'badge'
  | 'date'
  | 'datetime'
  | 'currency'
  | 'link'
  | 'image'
  | 'code'
  | 'masked'
  | 'json'
  | 'boolean';
export type AdminBadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
export type AdminFieldWidget = 'input' | 'textarea' | 'select' | 'json' | 'datetime' | 'number' | 'boolean';
export type AdminActionScope = 'row' | 'bulk' | 'page';
export type AdminActionVariant = 'default' | 'primary' | 'danger';
export type AdminActionFieldType = 'text' | 'textarea' | 'number' | 'boolean' | 'select' | 'json';
export type AdminFilterScalar = string | number | boolean | null;
export type AdminFilterTuple = [string, string, AdminFilterScalar | AdminFilterScalar[]];

export interface AdminTableOperations {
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

export interface AdminFieldFilterOption {
  label: LocalizedString;
  value: string | number | boolean;
}

export interface AdminFieldFilterConfig {
  field: string;
  label: LocalizedString;
  type: 'select' | 'boolean' | 'text' | 'number';
  operator: '==' | '!=' | '>' | '>=' | '<' | '<=' | 'contains';
  options?: AdminFieldFilterOption[];
}

export interface AdminSortConfig {
  field: string;
  direction: 'asc' | 'desc';
}

export interface AdminPresetViewConfig {
  id: string;
  label: LocalizedString;
  filter?: AdminFilterTuple[];
  sort?: AdminSortConfig;
}

export interface AdminActionFieldConfig {
  name: string;
  label: LocalizedString;
  type: AdminActionFieldType;
  required?: boolean;
  placeholder?: LocalizedString;
  defaultValue?: string | number | boolean | Record<string, unknown> | unknown[];
  options?: AdminFieldFilterOption[];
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

export interface AdminActionConfig {
  id: string;
  label: LocalizedString;
  scope: AdminActionScope;
  icon?: string;
  variant: AdminActionVariant;
  confirm?: AdminActionConfirm;
  fields?: AdminActionFieldConfig[];
  when?: AdminActionCondition;
  hasHandler: boolean;
  href?: string;
  openInNewTab?: boolean;
}

export interface AdminActionResult {
  ok?: boolean;
  message?: LocalizedString;
  refresh?: boolean;
  redirectUrl?: string;
  data?: unknown;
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
  kind: 'table';
  id: string;
  table: string;
  label: LocalizedString;
  section?: LocalizedString;
  builtinSection?: AdminBuiltinSection;
  icon: string;
  tabs: AdminTableTab[];
  operations: AdminTableOperations;
  columns?: AdminColumnConfig[];
  hideUnspecifiedColumns?: boolean;
  filters?: AdminFieldFilterConfig[];
  views?: AdminPresetViewConfig[];
  defaultSort?: AdminSortConfig;
  pageSize?: number;
  actions?: AdminActionConfig[];
  customTabs?: AdminCustomTabConfig[];
  slots?: AdminTableSlotsConfig;
}

export interface AdminPageMenuItem extends AdminUiMountConfig {
  kind: 'page';
  id: string;
  label: LocalizedString;
  section?: LocalizedString;
  builtinSection?: AdminBuiltinSection;
  icon: string;
  actions?: AdminActionConfig[];
}

export interface AdminLinkMenuItem {
  kind: 'link';
  id: string;
  label: LocalizedString;
  href: string;
  section?: LocalizedString;
  builtinSection?: AdminBuiltinSection;
  icon: string;
  openInNewTab?: boolean;
}

export type AdminMenuItem = AdminTableMenuItem | AdminPageMenuItem | AdminLinkMenuItem;

export interface AdminExtensionsMeta {
  enabled: boolean;
  basePath: string;
  modules: string[];
}

export interface SchemaState {
  schema: Schema;
  menu: AdminMenuItem[];
  extensions: AdminExtensionsMeta;
  i18n: AdminI18nMeta;
  loading: boolean;
  error: string | null;
}

// ── Helpers ─────────────────────────────────────────────

export const DEFAULT_ADMIN_OPERATIONS: AdminTableOperations = {
  create: true,
  update: true,
  delete: true,
  import: true,
  export: true,
  duplicate: false,
};

/**
 * Default operations for Database -> Tables (`/admin/database/tables`),
 * which intentionally keeps CSV/JSON export disabled (export is enabled by
 * default on `config.admin.menu` table views via `DEFAULT_ADMIN_OPERATIONS`).
 */
export const DATABASE_TABLES_OPERATIONS: AdminTableOperations = {
  create: true,
  update: true,
  delete: true,
  import: true,
  export: false,
  duplicate: false,
};

export const DEFAULT_ADMIN_EXTENSIONS: AdminExtensionsMeta = {
  enabled: false,
  basePath: '/admin/extensions',
  modules: [],
};

function isLocalizedString(value: unknown): value is LocalizedString {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * Normalize raw menu items from the server or legacy partial test mocks.
 */
export function normalizeAdminMenuItem(raw: Partial<AdminMenuItem> & Record<string, unknown>): AdminMenuItem {
  const kind = raw.kind ?? 'table';
  const section = isLocalizedString(raw.section) ? raw.section : undefined;
  const builtinSection = section === undefined && isAdminBuiltinSection(raw.builtinSection)
    ? raw.builtinSection
    : undefined;
  const sectionPlacement = {
    ...(section !== undefined ? { section } : {}),
    ...(builtinSection !== undefined ? { builtinSection } : {}),
  };
  if (kind === 'link') {
    return {
      kind: 'link',
      id: typeof raw.id === 'string' && raw.id ? raw.id : 'link',
      label: isLocalizedString(raw.label) ? raw.label : '',
      href: typeof raw.href === 'string' ? raw.href : '/',
      ...sectionPlacement,
      icon: typeof raw.icon === 'string' ? raw.icon : 'tables',
      ...(typeof raw.openInNewTab === 'boolean' ? { openInNewTab: raw.openInNewTab } : {}),
    };
  }
  if (kind === 'page') {
    return {
      kind: 'page',
      id: typeof raw.id === 'string' && raw.id ? raw.id : 'page',
      label: isLocalizedString(raw.label) ? raw.label : '',
      ...sectionPlacement,
      icon: typeof raw.icon === 'string' ? raw.icon : 'tables',
      ...(typeof raw.module === 'string' ? { module: raw.module } : {}),
      ...(typeof raw.tag === 'string' ? { tag: raw.tag } : {}),
      ...(typeof raw.iframeSrc === 'string' ? { iframeSrc: raw.iframeSrc } : {}),
      ...(raw.props && typeof raw.props === 'object' ? { props: raw.props as Record<string, unknown> } : {}),
      ...(Array.isArray(raw.actions) ? { actions: raw.actions as AdminActionConfig[] } : {}),
    };
  }
  const table = typeof raw.table === 'string' ? raw.table : '';
  const ops = (raw.operations && typeof raw.operations === 'object')
    ? (raw.operations as Partial<AdminTableOperations>)
    : undefined;
  const { section: _rawSection, builtinSection: _rawBuiltinSection, ...restRaw } = raw;
  return {
    ...restRaw,
    kind: 'table',
    id: typeof raw.id === 'string' && raw.id ? raw.id : table,
    table,
    label: isLocalizedString(raw.label) && (typeof raw.label !== 'string' || raw.label) ? raw.label : table,
    ...sectionPlacement,
    icon: typeof raw.icon === 'string' ? raw.icon : 'tables',
    tabs: Array.isArray(raw.tabs) && raw.tabs.length > 0 ? (raw.tabs as AdminTableTab[]) : ['records'],
    operations: {
      create: ops?.create ?? DEFAULT_ADMIN_OPERATIONS.create,
      update: ops?.update ?? DEFAULT_ADMIN_OPERATIONS.update,
      delete: ops?.delete ?? DEFAULT_ADMIN_OPERATIONS.delete,
      import: ops?.import ?? DEFAULT_ADMIN_OPERATIONS.import,
      export: ops?.export ?? DEFAULT_ADMIN_OPERATIONS.export,
      duplicate: ops?.duplicate ?? DEFAULT_ADMIN_OPERATIONS.duplicate,
    },
  } as AdminTableMenuItem;
}

export function normalizeAdminMenu(rawMenu: unknown): AdminMenuItem[] {
  if (!Array.isArray(rawMenu)) return [];
  return rawMenu
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => normalizeAdminMenuItem(entry));
}

function normalizeExtensionsMeta(raw: unknown): AdminExtensionsMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ADMIN_EXTENSIONS, modules: [] };
  }
  const data = raw as Partial<AdminExtensionsMeta>;
  return {
    enabled: data.enabled === true,
    basePath: typeof data.basePath === 'string' && data.basePath ? data.basePath : '/admin/extensions',
    modules: Array.isArray(data.modules) ? data.modules.filter((m): m is string => typeof m === 'string') : [],
  };
}

function normalizeI18nMeta(raw: unknown): AdminI18nMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ADMIN_I18N, locales: [...DEFAULT_ADMIN_I18N.locales], messages: {} };
  }
  const data = raw as Partial<AdminI18nMeta>;
  const locales = Array.isArray(data.locales) && data.locales.length > 0
    ? data.locales.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
    : [...DEFAULT_ADMIN_I18N.locales];
  return {
    ...(typeof data.defaultLocale === 'string' && data.defaultLocale.trim()
      ? { defaultLocale: data.defaultLocale.trim() }
      : {}),
    locales: locales.length > 0 ? locales : [...DEFAULT_ADMIN_I18N.locales],
    messages: data.messages && typeof data.messages === 'object' && !Array.isArray(data.messages)
      ? data.messages
      : {},
  };
}

// ── Store ───────────────────────────────────────────────

const store = writable<SchemaState>({
  schema: {},
  menu: [],
  extensions: { ...DEFAULT_ADMIN_EXTENSIONS, modules: [] },
  i18n: { ...DEFAULT_ADMIN_I18N, locales: [...DEFAULT_ADMIN_I18N.locales], messages: {} },
  loading: false,
  error: null,
});

let latestLoadRequest = 0;
let inFlightLoad: Promise<Schema | null> | null = null;

/**
 * Fetch schema, top-level admin menu, and extension metadata from the server.
 */
async function loadSchema(options: { silent?: boolean } = {}): Promise<Schema | null> {
  if (inFlightLoad) {
    return inFlightLoad;
  }

  const requestId = ++latestLoadRequest;
  if (!options.silent) {
    store.update((s) => ({ ...s, loading: true, error: null }));
  }

  const request = (async () => {
    try {
      const data = await api.fetch<{
        schema: Schema;
        menu?: AdminMenuItem[];
        extensions?: AdminExtensionsMeta;
        i18n?: AdminI18nMeta;
      }>('data/schema');
      if (requestId !== latestLoadRequest) return null;
      const i18n = normalizeI18nMeta(data.i18n);
      applyServerI18n(i18n);
      store.set({
        schema: data.schema,
        menu: normalizeAdminMenu(data.menu),
        extensions: normalizeExtensionsMeta(data.extensions),
        i18n,
        loading: false,
        error: null,
      });
      return data.schema;
    } catch (err) {
      if (requestId !== latestLoadRequest) return null;
      const message = describeActionError(err, 'Failed to load schema.');
      store.update((s) => ({ ...s, loading: false, error: message }));
      return null;
    } finally {
      if (requestId === latestLoadRequest) {
        inFlightLoad = null;
      }
    }
  })();

  inFlightLoad = request;
  return request;
}

function reset(): void {
  ++latestLoadRequest;
  inFlightLoad = null;
  store.set({
    schema: {},
    menu: [],
    extensions: { ...DEFAULT_ADMIN_EXTENSIONS, modules: [] },
    i18n: { ...DEFAULT_ADMIN_I18N, locales: [...DEFAULT_ADMIN_I18N.locales], messages: {} },
    loading: false,
    error: null,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Saving the local schema can rebuild and restart the Worker before reads resume.
const SCHEMA_RELOAD_TIMEOUT_MS = 15_000;

async function waitForSchema(
  predicate: (schema: Schema) => boolean,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    timeoutMessage?: string;
  } = {},
): Promise<Schema> {
  const {
    timeoutMs = SCHEMA_RELOAD_TIMEOUT_MS,
    intervalMs = 250,
    timeoutMessage = 'Schema update did not propagate in time.',
  } = options;

  const initialSchema = get(store).schema;
  if (predicate(initialSchema)) {
    return initialSchema;
  }

  const deadline = Date.now() + timeoutMs;
  let lastError: Error | null = null;

  while (Date.now() < deadline) {
    const schema = await loadSchema({ silent: true });
    if (schema && predicate(schema)) {
      return schema;
    }
    if (!schema) {
      lastError = new Error(get(store).error || timeoutMessage);
    }
    await sleep(intervalMs);
  }

  throw lastError ?? new Error(timeoutMessage);
}

async function waitForTableReady(
  tableName: string,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    timeoutMessage?: string;
  } = {},
): Promise<void> {
  const {
    timeoutMs = SCHEMA_RELOAD_TIMEOUT_MS,
    intervalMs = 250,
    timeoutMessage = `Table "${tableName}" did not become ready in time.`,
  } = options;

  await waitForSchema(
    (schema) => Object.hasOwn(schema, tableName),
    { timeoutMs, intervalMs, timeoutMessage },
  );

  const deadline = Date.now() + timeoutMs;
  let lastError: Error | null = null;

  while (Date.now() < deadline) {
    try {
      await api.fetch(buildAdminRecordsPath(tableName, { params: { limit: 1 } }));
      return;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(`Table "${tableName}" is not ready yet.`);
    }
    await sleep(intervalMs);
  }

  throw lastError ?? new Error(timeoutMessage);
}

/**
 * Derived list of all table names, sorted.
 */
export const tableNames = derived(store, ($state) => {
  return Object.keys($state.schema).sort();
});

export const adminMenu = derived(store, ($state) => {
  return $state.menu;
});

export const adminExtensions = derived(store, ($state) => {
  return $state.extensions;
});

export const adminI18n = derived(store, ($state) => {
  return $state.i18n;
});

// ── Export ───────────────────────────────────────────────

export const schemaStore = {
  subscribe: store.subscribe,
  loadSchema,
  reset,
  waitForSchema,
  waitForTableReady,
};
