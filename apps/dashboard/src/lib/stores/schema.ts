/**
 * Schema state store.
 *
 * Fetches the configured tables from the business table catalog.
 */

import { writable, derived, get } from 'svelte/store';
import { api } from '$lib/api';
import { describeActionError } from '$lib/error-messages';
import type { SchemaField, IndexConfig } from '$lib/constants';
import { buildAdminRecordsPath } from '$lib/database-target';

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

export interface AdminMenuItem {
  table: string;
  label: string;
  section?: string;
  icon: string;
  tabs: AdminTableTab[];
}

export interface SchemaState {
  schema: Schema;
  menu: AdminMenuItem[];
  loading: boolean;
  error: string | null;
}

// ── Store ───────────────────────────────────────────────

const store = writable<SchemaState>({
  schema: {},
  menu: [],
  loading: false,
  error: null,
});

let latestLoadRequest = 0;
let inFlightLoad: Promise<Schema | null> | null = null;

/**
 * Fetch schema and top-level admin menu from the server and update the store.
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
      const data = await api.fetch<{ schema: Schema; menu?: AdminMenuItem[] }>('data/schema');
      if (requestId !== latestLoadRequest) return null;
      store.set({
        schema: data.schema,
        menu: Array.isArray(data.menu) ? data.menu : [],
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

// ── Export ───────────────────────────────────────────────

export const schemaStore = {
  subscribe: store.subscribe,
  loadSchema,
  reset,
  waitForSchema,
  waitForTableReady,
};
