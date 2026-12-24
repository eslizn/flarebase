import type { Context } from 'hono';
import {
  FlareBaseError,
  FunctionError,
  resolveAdminI18n,
  resolveAdminMenu,
  resolveDatabaseTables,
  resolveLocalizedString,
  type AdminActionHandlerContext,
  type AdminCrudListParams,
  type AdminCrudListResult,
  type AdminFilterTuple,
  type AdminMenuItem,
  type AdminMenuRuntimeContext,
  type AdminTableMenuItem,
  type FlareBaseConfig,
  type ResolvedAdminMenuItem,
} from '@flarebase/shared';
import type { HonoEnv } from './hono.js';
import { requireRequestBackground } from './worker-bindings.js';
import { parseConfig } from './runtime-config.js';
import { buildFunctionContext, getWorkerUrl } from './functions.js';
import { resolveRootServiceKey } from './service-key.js';
import { resolveBusinessTableStorage } from './business-table-storage.js';
import { normalizeRow, stripInternalFields } from './d1-handler.js';

export type AdminMenuCrudOperation = 'list' | 'create' | 'update' | 'delete';

export interface LiveAdminMenuMatch {
  resolved: ResolvedAdminMenuItem;
  raw: AdminMenuItem;
}

function rawMenuItemId(entry: AdminMenuItem, index: number): string {
  if (entry.kind === 'link') return entry.id ?? `link-${index}`;
  if (entry.kind === 'page') return entry.id;
  return entry.id ?? entry.table;
}

export function findLiveAdminMenuItem(
  config: FlareBaseConfig,
  menuId: string,
): LiveAdminMenuMatch | null {
  const resolvedMenu = resolveAdminMenu(config);
  const canonicalTarget = menuId.toLowerCase();
  const resolved = resolvedMenu.find((item) => item.id.toLowerCase() === canonicalTarget);
  if (!resolved) return null;

  const appEntries = config.admin?.menu ?? [];
  for (let i = 0; i < appEntries.length; i += 1) {
    const raw = appEntries[i];
    if (rawMenuItemId(raw, i).toLowerCase() === canonicalTarget) {
      return { resolved, raw };
    }
  }

  for (const plugin of config.plugins ?? []) {
    const entries = plugin?.adminMenu ?? [];
    for (let i = 0; i < entries.length; i += 1) {
      const raw = entries[i];
      if (rawMenuItemId(raw, i).toLowerCase() === canonicalTarget) {
        return { resolved, raw };
      }
    }
  }

  return null;
}

export function resolveAdminRequestLocale(
  c: Context<HonoEnv>,
  config: FlareBaseConfig,
): string {
  const headerLocale = c.req.header('x-flarebase-locale')?.trim();
  if (headerLocale) return headerLocale;
  const acceptLang = c.req.header('accept-language')?.split(',')[0]?.split(';')[0]?.trim();
  if (acceptLang) return acceptLang;
  try {
    return resolveAdminI18n(config).defaultLocale ?? 'en';
  } catch {
    return 'en';
  }
}

export function buildAdminMenuContext(
  c: Context<HonoEnv>,
  config: FlareBaseConfig,
  menuId: string,
  table?: string,
): AdminMenuRuntimeContext {
  const executionCtx = requireRequestBackground(c);
  const origin = getWorkerUrl(c.req.url, c.env) ?? new URL(c.req.url).origin;
  const fnCtx = buildFunctionContext({
    request: c.req.raw,
    auth: null,
    config,
    serviceKey: resolveRootServiceKey(config, c.env),
    env: c.env,
    executionCtx,
    workerUrl: origin,
  });

  const adminId = (c.get('adminId' as never) as string | undefined) ?? null;
  const locale = resolveAdminRequestLocale(c, config);

  return {
    menuId,
    ...(table ? { table } : {}),
    locale,
    adminUser: { id: adminId },
    admin: fnCtx.admin as unknown as AdminMenuRuntimeContext['admin'],
    ...(fnCtx.storage !== undefined ? { storage: fnCtx.storage as unknown as Record<string, unknown> } : {}),
    env: c.env as unknown as Record<string, unknown>,
    request: c.req.raw,
    waitUntil(promise: Promise<unknown>): void {
      executionCtx.waitUntil(promise);
    },
  };
}

export function assertMenuTableAccess(
  config: FlareBaseConfig,
  menuId: string,
  tableName: string,
  operation: AdminMenuCrudOperation | 'import',
): LiveAdminMenuMatch & { resolved: Extract<ResolvedAdminMenuItem, { kind: 'table' }>; raw: AdminTableMenuItem } {
  const match = findLiveAdminMenuItem(config, menuId);
  if (!match || match.resolved.kind !== 'table' || match.resolved.table !== tableName) {
    throw new FlareBaseError(404, `Admin menu '${menuId}' for table '${tableName}' was not found.`, undefined, 'not-found');
  }
  if (operation !== 'list' && match.resolved.operations[operation] === false) {
    throw new FlareBaseError(
      403,
      `Operation '${operation}' is disabled for admin menu '${match.resolved.id}'.`,
      undefined,
      'operation-disabled',
    );
  }
  return match as LiveAdminMenuMatch & {
    resolved: Extract<ResolvedAdminMenuItem, { kind: 'table' }>;
    raw: AdminTableMenuItem;
  };
}

function createContextWithoutMenuParam(
  c: Context<HonoEnv>,
  overrideBody?: unknown,
): Context<HonoEnv> {
  const url = new URL(c.req.url);
  url.searchParams.delete('menu');
  const strippedUrl = url.toString();

  const reqProxy = new Proxy(c.req, {
    get(target, prop) {
      if (prop === 'url') return strippedUrl;
      if (prop === 'query') {
        return (key?: string) => {
          if (key === 'menu') return undefined;
          if (key !== undefined) return url.searchParams.get(key) ?? undefined;
          const out: Record<string, string> = {};
          for (const [k, v] of url.searchParams.entries()) {
            out[k] = v;
          }
          return out;
        };
      }
      if (prop === 'json' && overrideBody !== undefined) {
        return async () => overrideBody;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return new Proxy(c, {
    get(target, prop) {
      if (prop === 'req') return reqProxy;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function parseOptionalFilterJson(raw: string | undefined): AdminFilterTuple[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as AdminFilterTuple[] : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonOrThrow(response: Response): Promise<unknown> {
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const err = payload as { message?: string; code?: string } | null;
    throw new FlareBaseError(
      response.status,
      err?.message ?? `Request failed with status ${response.status}.`,
      undefined,
      typeof err?.code === 'string' ? err.code : undefined,
    );
  }
  return payload;
}

function mapHandlerError(error: unknown): never {
  if (error instanceof FlareBaseError) throw error;
  if (error instanceof FunctionError) {
    throw new FlareBaseError(error.httpStatus, error.message, undefined, error.code);
  }
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown; httpStatus?: unknown; status?: unknown };
    const status = typeof candidate.httpStatus === 'number'
      ? candidate.httpStatus
      : typeof candidate.status === 'number'
        ? candidate.status
        : undefined;
    if (status && typeof candidate.message === 'string') {
      throw new FlareBaseError(
        status,
        candidate.message,
        undefined,
        typeof candidate.code === 'string' ? candidate.code : undefined,
      );
    }
  }
  throw error;
}

export async function executeAdminMenuCrud(
  c: Context<HonoEnv>,
  tableName: string,
  operation: AdminMenuCrudOperation,
  defaultExecutor: (ctxOverride: Context<HonoEnv>) => Promise<Response>,
): Promise<Response> {
  const menuId = c.req.query('menu');
  if (!menuId) {
    return await defaultExecutor(c);
  }

  const config = parseConfig(c.env);
  const { resolved, raw } = assertMenuTableAccess(config, menuId, tableName, operation);
  const strippedCtx = createContextWithoutMenuParam(c);
  const handler = raw.handlers?.[operation];

  if (typeof handler !== 'function') {
    return await defaultExecutor(strippedCtx);
  }

  const menuCtx = buildAdminMenuContext(c, config, resolved.id, tableName);

  try {
    if (operation === 'list') {
      const url = new URL(strippedCtx.req.url);
      const query: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) query[k] = v;
      const limitRaw = Number(query.limit ?? '20');
      const offsetRaw = Number(query.offset ?? '0');
      const params: AdminCrudListParams = {
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 20,
        offset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0,
        ...(query.search !== undefined ? { search: query.search } : {}),
        ...(query.sort !== undefined ? { sort: query.sort } : {}),
        ...(query.filter !== undefined ? { filter: parseOptionalFilterJson(query.filter) } : {}),
        ...(query.orFilter !== undefined ? { orFilter: parseOptionalFilterJson(query.orFilter) } : {}),
        ...(query.includeTotal !== undefined ? { includeTotal: !['0', 'false'].includes(query.includeTotal.toLowerCase()) } : {}),
        query,
      };
      const defaultList = async (): Promise<AdminCrudListResult> => {
        const res = await defaultExecutor(strippedCtx);
        return await readJsonOrThrow(res) as AdminCrudListResult;
      };
      const result = await raw.handlers!.list!(menuCtx, params, defaultList);
      return c.json({
        items: result.items,
        total: result.total ?? result.items.length,
        ...(result.hasMore !== undefined ? { hasMore: result.hasMore } : {}),
      }, 200);
    }

    if (operation === 'create') {
      const body = await c.req.json<Record<string, unknown>>().catch(() => {
        throw new FlareBaseError(400, 'Invalid JSON body.');
      });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new FlareBaseError(400, 'Request body must be a JSON object.');
      }
      const defaultCreate = async (override?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const nextCtx = createContextWithoutMenuParam(c, override ?? body);
        const res = await defaultExecutor(nextCtx);
        return await readJsonOrThrow(res) as Record<string, unknown>;
      };
      const created = await raw.handlers!.create!(menuCtx, body, defaultCreate);
      return c.json(created, 201);
    }

    if (operation === 'update') {
      const id = c.req.param('id')!;
      const body = await c.req.json<Record<string, unknown>>().catch(() => {
        throw new FlareBaseError(400, 'Invalid JSON body.');
      });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new FlareBaseError(400, 'Request body must be a JSON object.');
      }
      const defaultUpdate = async (override?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const nextCtx = createContextWithoutMenuParam(c, override ?? body);
        const res = await defaultExecutor(nextCtx);
        return await readJsonOrThrow(res) as Record<string, unknown>;
      };
      const updated = await raw.handlers!.update!(menuCtx, id, body, defaultUpdate);
      return c.json(updated, 200);
    }

    // delete
    const id = c.req.param('id')!;
    const defaultDelete = async (): Promise<{ deleted: boolean }> => {
      const res = await defaultExecutor(strippedCtx);
      return await readJsonOrThrow(res) as { deleted: boolean };
    };
    const deleted = await raw.handlers!.delete!(menuCtx, id, defaultDelete);
    return c.json(deleted ?? { deleted: true }, 200);
  } catch (error) {
    mapHandlerError(error);
  }
}

function sanitizeActionRedirectUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const hasCtrl = [...trimmed].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f);
  if (!trimmed || hasCtrl || trimmed.includes('\\')) return undefined;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function executeAdminMenuAction(
  c: Context<HonoEnv>,
  menuId: string,
  actionId: string,
  body: { ids?: string[]; input?: Record<string, unknown> },
): Promise<Response> {
  const config = parseConfig(c.env);
  const match = findLiveAdminMenuItem(config, menuId);
  if (!match) {
    throw new FlareBaseError(404, `Admin menu '${menuId}' was not found.`, undefined, 'not-found');
  }
  const { resolved, raw } = match;
  if (resolved.kind === 'link' || raw.kind === 'link') {
    throw new FlareBaseError(404, `Admin menu '${menuId}' does not support actions.`, undefined, 'not-found');
  }

  const rawAction = (raw.actions ?? []).find((entry) => entry.id.toLowerCase() === actionId.toLowerCase());
  if (!rawAction || typeof rawAction.handler !== 'function') {
    throw new FlareBaseError(404, `Action '${actionId}' on menu '${resolved.id}' was not found.`, undefined, 'not-found');
  }

  const scope = rawAction.scope ?? (resolved.kind === 'page' ? 'page' : 'row');
  const requestedIds = Array.isArray(body.ids) ? body.ids : [];
  let ids: string[] = [];
  let rows: Record<string, unknown>[] = [];

  if (scope === 'row' || scope === 'bulk') {
    if (resolved.kind !== 'table') {
      throw new FlareBaseError(400, `Action '${rawAction.id}' requires a table menu item.`, undefined, 'validation-failed');
    }
    if (scope === 'row' && requestedIds.length !== 1) {
      throw new FlareBaseError(400, `Action '${rawAction.id}' requires exactly one record id.`, undefined, 'validation-failed');
    }
    if (scope === 'bulk' && (requestedIds.length === 0 || requestedIds.length > 100)) {
      throw new FlareBaseError(400, `Action '${rawAction.id}' requires between 1 and 100 record ids.`, undefined, 'validation-failed');
    }
    ids = [...requestedIds];
    const tables = resolveDatabaseTables(config);
    const tableConfig = tables[resolved.table];
    if (!tableConfig) {
      throw new FlareBaseError(404, `Table '${resolved.table}' was not found.`, undefined, 'not-found');
    }
    const store = resolveBusinessTableStorage(c.env, tables, resolved.table);
    if (tableConfig.storage !== 'do') {
      await store.schema.ensureReady();
    }
    const fetched = await Promise.all(ids.map((id) => store.readRecord(resolved.table, id)));
    rows = fetched
      .filter((row): row is Record<string, unknown> => row !== null)
      .map((row) => normalizeRow(stripInternalFields(row), tableConfig));
    if (rows.length === 0) {
      throw new FlareBaseError(404, `No matching records found in '${resolved.table}'.`, undefined, 'not-found');
    }
    if (scope === 'row' && rows.length !== 1) {
      throw new FlareBaseError(404, `Record '${ids[0]}' not found in '${resolved.table}'.`, undefined, 'not-found');
    }
  }

  const input = body.input && typeof body.input === 'object' && !Array.isArray(body.input)
    ? body.input
    : {};
  const locale = resolveAdminRequestLocale(c, config);
  const i18nConfig = resolveAdminI18n(config);
  const fallbackLocale = i18nConfig.defaultLocale;

  const resolveDictForLocale = (targetLocale: string): Record<string, string> | undefined => {
    const lower = targetLocale.trim().toLowerCase().replace(/_/g, '-');
    const entries = Object.entries(i18nConfig.messages);
    for (const [key, dict] of entries) {
      if (key.toLowerCase().replace(/_/g, '-') === lower) return dict;
    }
    if (lower === 'zh' || lower === 'zh-sg' || lower === 'zh-hans' || lower.startsWith('zh-hans-')) {
      for (const [key, dict] of entries) {
        if (key.toLowerCase() === 'zh-cn') return dict;
      }
    }
    const base = lower.split('-')[0];
    if (base) {
      for (const [key, dict] of entries) {
        const k = key.toLowerCase().replace(/_/g, '-');
        if (k === base || k.startsWith(`${base}-`)) return dict;
      }
    }
    return undefined;
  };

  const lookupMessageKey = (key: string): string | undefined => {
    const candidates = [locale, ...(fallbackLocale ? [fallbackLocale] : []), 'en'];
    for (const candidate of candidates) {
      const dict = resolveDictForLocale(candidate);
      if (dict && Object.hasOwn(dict, key)) return dict[key];
    }
    return undefined;
  };

  const resolveActionText = (value: Parameters<typeof resolveLocalizedString>[0]): string | undefined => {
    const localized = resolveLocalizedString(value, locale, fallbackLocale);
    if (localized === undefined) return undefined;
    if (localized.startsWith('$t:')) {
      const key = localized.slice(3).trim();
      if (!key) return '';
      return lookupMessageKey(key) ?? key;
    }
    return lookupMessageKey(localized) ?? localized;
  };

  for (const field of rawAction.fields ?? []) {
    if (!field.required) continue;
    const val = input[field.name];
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      const resolvedFieldLabel = resolveActionText(field.label) ?? field.name;
      throw new FlareBaseError(
        400,
        `Field '${resolvedFieldLabel}' is required.`,
        { [field.name]: { code: 'required', message: `Field '${resolvedFieldLabel}' is required.` } },
        'validation-failed',
      );
    }
  }

  const baseCtx = buildAdminMenuContext(
    c,
    config,
    resolved.id,
    resolved.kind === 'table' ? resolved.table : undefined,
  );
  const actionCtx: AdminActionHandlerContext = {
    ...baseCtx,
    actionId: rawAction.id,
    scope,
    ids,
    rows,
    ...(scope === 'row' ? { id: ids[0], row: rows[0] } : {}),
    input,
  };

  try {
    const result = await rawAction.handler(actionCtx);
    const redirectUrl = sanitizeActionRedirectUrl(result?.redirectUrl);
    const resolvedMessage = resolveActionText(result?.message);
    return c.json({
      ok: true,
      ...(resolvedMessage ? { message: resolvedMessage } : {}),
      refresh: result?.refresh ?? true,
      ...(redirectUrl ? { redirectUrl } : {}),
      ...(result?.data !== undefined ? { data: result.data } : {}),
    });
  } catch (error) {
    mapHandlerError(error);
  }
}
