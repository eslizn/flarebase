/**
 * Dev Sidecar HTTP Server — Schema editing bridge for admin dashboard.
 *
 * Runs alongside `wrangler dev` on port+1 (default :8788).
 * The local Wrangler proxy forwards dashboard configuration requests here.
 * After modifying flarebase.config.ts, the existing fs.watch in dev.ts
 * detects the change and auto-restarts wrangler.
 *
 *
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import chalk from 'chalk';
import * as joseLib from 'jose';
import * as configEditor from './config-editor.js';
import { loadConfigSafe } from './load-config.js';
import { removeEnvValue, upsertEnvValue } from './local-secrets.js';
import { readExplicitEnvFile } from './env-file.js';
import { execTsxSync } from './node-tools.js';
import { resolveDatabaseTables, type FlareBaseConfig, type SchemaField, type IndexConfig } from '@flarebase/shared';
// ─── Types ───

export interface SidecarOptions {
  port: number;
  workerPort: number;
  configPath: string;
  projectDir: string;
  adminSecret: string;
  envFile?: string;
  readRuntimeEnv?: () => Record<string, string>;
}

// ─── JWT Verification (HS256, matching server's jose-based signing) ───

async function verifyAdminJwt(token: string, secret: string): Promise<boolean> {
  try {
    const secretKey = new TextEncoder().encode(secret);
    await joseLib.jwtVerify(token, secretKey, { issuer: 'flarebase:admin', algorithms: ['HS256'], requiredClaims: ['sub', 'exp'] });
    return true;
  } catch {
    return false;
  }
}

async function verifyAuth(req: IncomingMessage, opts: SidecarOptions): Promise<boolean> {
  const authorization = req.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return false;
  const secret = opts.readRuntimeEnv?.().JWT_ADMIN_SECRET ?? opts.adminSecret;
  if (!(await verifyAdminJwt(authorization.slice(7), secret))) return false;
  // The Worker holds the session authority and rejects revoked/deleted admins.
  try {
    const response = await fetch(`http://127.0.0.1:${opts.workerPort}/admin/api/data/dev-info`, {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

// ─── HTTP Helpers ───

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += bytes.length;
    if (received > 1024 * 1024) throw new Error('Request body exceeds 1 MiB.');
    chunks.push(bytes);
  }
  const text = Buffer.concat(chunks).toString('utf-8');
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error('Invalid JSON body.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Expected a JSON object.');
  }
  return data as Record<string, unknown>;
}

function rejectOldSchemaSelectors(body: Record<string, unknown>): void {
  if (['dbKey', 'namespace', 'instance', 'instanceId'].some(key => Object.hasOwn(body, key))) {
    throw new Error('Database and instance selectors have been removed.');
  }
}

function parsePath(urlPath: string): string[] {
  return urlPath.split('/').filter(Boolean);
}

function sanitizeForLog(value: string): string {
  const escape = String.fromCharCode(27);
  const ansiPattern = new RegExp(`${escape}\\[[0-9;]*[A-Za-z]`, 'g');
  const cleaned = value
    .replace(ansiPattern, '')
    .replace(/[\r\n\t]+/g, ' ');
  return cleaned.replace(/[^ -~]/g, '?');
}

function loadSidecarConfig(opts: SidecarOptions): FlareBaseConfig {
  return loadConfigSafe(opts.configPath, opts.projectDir, {
    env: opts.readRuntimeEnv?.() ?? readExplicitEnvFile(opts.envFile),
  }) as FlareBaseConfig;
}

function canEditOAuthSettings(envFile?: string): envFile is string {
  if (!envFile) return false;
  try {
    accessSync(envFile, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeEnvSegment(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function getOAuthEnvKeys(provider: string): {
  clientId: string;
  clientSecret: string;
  issuer?: string;
  scopes?: string;
} {
  if (provider.startsWith('oidc:')) {
    const oidcName = normalizeEnvSegment(provider.slice(5)) || 'CUSTOM';
    return {
      clientId: `FLAREBASE_OIDC_${oidcName}_CLIENT_ID`,
      clientSecret: `FLAREBASE_OIDC_${oidcName}_CLIENT_SECRET`,
      issuer: `FLAREBASE_OIDC_${oidcName}_ISSUER`,
      scopes: `FLAREBASE_OIDC_${oidcName}_SCOPES`,
    };
  }

  const providerName = normalizeEnvSegment(provider) || 'CUSTOM';
  return {
    clientId: `FLAREBASE_OAUTH_${providerName}_CLIENT_ID`,
    clientSecret: `FLAREBASE_OAUTH_${providerName}_CLIENT_SECRET`,
  };
}

function syncOAuthSettings(
  envFile: string,
  allowedOAuthProviders: string[] | undefined,
  oauth: Record<string, {
    clientId: string | null;
    clientSecret: string | null;
    issuer: string | null;
    scopes: string[];
  }> | undefined,
): void {
  // Revalidate the startup-selected path before writing. Neither the request
  // nor project files may select a different destination.
  readExplicitEnvFile(envFile);
  const updates = new Map<string, string | null>();
  if (allowedOAuthProviders !== undefined) {
    updates.set('FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS', allowedOAuthProviders.join(','));
  }
  for (const [provider, config] of Object.entries(oauth ?? {})) {
    const keys = getOAuthEnvKeys(provider);
    updates.set(keys.clientId, config.clientId);
    updates.set(keys.clientSecret, config.clientSecret);
    if (keys.issuer) updates.set(keys.issuer, config.issuer);
    if (keys.scopes) updates.set(keys.scopes, config.scopes.map((scope) => scope.trim()).filter(Boolean).join(','));
  }
  for (const value of updates.values()) {
    if (value && /[\r\n\0]/.test(value)) throw new Error('OAuth environment values must be single-line strings.');
  }
  for (const [key, value] of updates) {
    if (value?.trim()) upsertEnvValue(envFile, key, value, '# FlareBase runtime variables');
    else removeEnvValue(envFile, key);
  }
}

function readAuthSettings(config: FlareBaseConfig): Record<string, unknown> {
  const authConfig = config.auth ?? {};
  const oauthEntries: Record<
    string,
    {
      clientId: string | null;
      clientSecret: string | null;
      issuer?: string | null;
      scopes?: string[];
    }
  > = {};

  const oauthConfig = authConfig.oauth ?? {};
  for (const [provider, value] of Object.entries(oauthConfig)) {
    if (!value || typeof value !== 'object') continue;
    const providerValue = value as Record<string, unknown>;

    if (provider === 'oidc') {
      for (const [oidcName, oidcValue] of Object.entries(providerValue)) {
        if (!oidcValue || typeof oidcValue !== 'object') continue;
        const oidcRecord = oidcValue as Record<string, unknown>;
        oauthEntries[`oidc:${oidcName}`] = {
          clientId: typeof oidcRecord.clientId === 'string' ? oidcRecord.clientId : null,
          clientSecret:
            typeof oidcRecord.clientSecret === 'string' ? oidcRecord.clientSecret : null,
          issuer: typeof oidcRecord.issuer === 'string' ? oidcRecord.issuer : null,
          scopes: Array.isArray(oidcRecord.scopes)
            ? oidcRecord.scopes.filter((scope): scope is string => typeof scope === 'string')
            : [],
        };
      }
      continue;
    }

    oauthEntries[provider] = {
      clientId: typeof providerValue.clientId === 'string' ? providerValue.clientId : null,
      clientSecret:
        typeof providerValue.clientSecret === 'string' ? providerValue.clientSecret : null,
    };
  }

  return {
    providers: Array.isArray(authConfig.allowedOAuthProviders)
      ? authConfig.allowedOAuthProviders
      : [],
    emailAuth: authConfig.emailAuth !== false,
    anonymousAuth: !!authConfig.anonymousAuth,
    allowedRedirectUrls: Array.isArray(authConfig.allowedRedirectUrls)
      ? authConfig.allowedRedirectUrls
      : [],
    session: {
      accessTokenTTL: authConfig.session?.accessTokenTTL ?? null,
      refreshTokenTTL: authConfig.session?.refreshTokenTTL ?? null,
      maxActiveSessions:
        typeof authConfig.session?.maxActiveSessions === 'number'
          ? authConfig.session.maxActiveSessions
          : null,
    },
    magicLink: {
      enabled: !!authConfig.magicLink?.enabled,
      autoCreate: authConfig.magicLink?.autoCreate !== false,
      tokenTTL: authConfig.magicLink?.tokenTTL ?? null,
    },
    emailOtp: {
      enabled: !!authConfig.emailOtp?.enabled,
      autoCreate: authConfig.emailOtp?.autoCreate !== false,
    },
    passkeys: {
      enabled: !!authConfig.passkeys?.enabled,
      rpName: authConfig.passkeys?.rpName ?? null,
      rpID: authConfig.passkeys?.rpID ?? null,
      origin: Array.isArray(authConfig.passkeys?.origin)
        ? authConfig.passkeys.origin
        : authConfig.passkeys?.origin
          ? [authConfig.passkeys.origin]
          : [],
    },
    oauth: oauthEntries,
  };
}

async function requestBackingTableRename(
  opts: SidecarOptions,
  authorization: string,
  oldName: string,
  newName: string,
  rollback = false,
): Promise<boolean> {
  const proof = await new joseLib.SignJWT({ oldName, newName, rollback })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('flarebase:dev-schema')
    .setAudience('flarebase:rename-table')
    .setIssuedAt()
    .setExpirationTime('30s')
    .sign(new TextEncoder().encode(opts.adminSecret));
  const response = await callWorkerAdmin<{ renamed: boolean }>(
    opts, authorization, 'data/dev/rename-table', { proof },
  );
  if (typeof response.renamed !== 'boolean') throw new Error('Invalid table rename response.');
  return response.renamed;
}

async function callWorkerAdmin<T>(
  opts: SidecarOptions,
  authorization: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${opts.workerPort}/admin/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authorization,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    let message = `${path} failed with ${response.status}`;
    try {
      const payload = (await response.json()) as { message?: string };
      if (payload.message) {
        message = payload.message;
      }
    } catch {
      // Keep the status-derived fallback.
    }
    throw new Error(message);
  }

  return response.json() as Promise<T>;
}

function resolveSidecarTables(opts: SidecarOptions): Record<string, import('@flarebase/shared').TableConfig> {
  const config = loadSidecarConfig(opts);
  return resolveDatabaseTables(config);
}

function assertAvailableTableName(opts: SidecarOptions, tableName: string): void {
  if (typeof tableName !== 'string' || !/^[a-z][a-z0-9_]*$/i.test(tableName)
    || tableName.toLowerCase().startsWith('sqlite_')) {
    throw new Error('Invalid or reserved table name.');
  }
  const tables = resolveSidecarTables(opts);
  if (Object.keys(tables).some(name => name.toLowerCase() === tableName.toLowerCase())) {
    throw new Error(`Table '${tableName}' already exists.`);
  }
  resolveDatabaseTables({ database: { tables: { ...tables, [tableName]: {} } } });
}

export async function renameBackingTable(
  opts: SidecarOptions,
  authorization: string,
  oldName: string,
  newName: string,
): Promise<boolean> {
  assertAvailableTableName(opts, newName);
  return requestBackingTableRename(opts, authorization, oldName, newName);
}

// ─── Route Handler ───

async function handleRoute(
  req: IncomingMessage,
  res: ServerResponse,
  opts: SidecarOptions,
): Promise<void> {
  const url = new URL(req.url!, `http://localhost:${opts.port}`);
  const segments = parsePath(url.pathname);
  const method = req.method!;
  const schemaPaths = segments[0] === 'schema';
  if (schemaPaths && ['dbKey', 'namespace', 'instance', 'instanceId'].some(key => url.searchParams.has(key))) {
    throw new Error('Database and instance selectors have been removed.');
  }
  const editorOpts = { configPath: opts.configPath };

  // GET /dev/status
  if (method === 'GET' && segments[0] === 'dev' && segments[1] === 'status') {
    json(res, 200, { mode: 'dev', configPath: opts.configPath, port: opts.port });
    return;
  }

  // GET /schema — read current schema
  if (method === 'GET' && segments[0] === 'schema' && segments.length === 1) {
    const schema = Object.fromEntries(Object.entries(resolveSidecarTables(opts)).map(([name, table]) => [name, {
      fields: table.schema ?? {}, indexes: table.indexes ?? [], fts: table.fts ?? [],
    }]));
    json(res, 200, { ok: true, schema });
    return;
  }

  // POST /schema/tables — create table
  if (
    method === 'POST' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments.length === 2
  ) {
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);
    const name = body.name as string;
    const schema = (body.schema as Record<string, SchemaField>) || {};

    if (!name) throw new Error('Table name is required.');

    assertAvailableTableName(opts, name);
    await configEditor.addTable(editorOpts, name, schema);
    json(res, 201, { ok: true, message: `Table '${name}' created.` });
    return;
  }

  // POST /schema/storage/buckets — create storage bucket
  if (
    method === 'POST' &&
    segments[0] === 'schema' &&
    segments[1] === 'storage' &&
    segments[2] === 'buckets' &&
    segments.length === 3
  ) {
    const body = await readBody(req);
    const name = body.name as string;

    if (!name) throw new Error('Bucket name is required.');

    await configEditor.addStorageBucket(editorOpts, name);
    json(res, 201, { ok: true, message: `Storage bucket '${name}' created.` });
    return;
  }

  // DELETE /schema/tables/:name — delete table
  if (
    method === 'DELETE' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments.length === 3
  ) {
    const tableName = segments[2];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);

    const tables = resolveSidecarTables(opts);
    if (Object.hasOwn(tables, tableName) && tables[tableName].storage === 'do') {
      throw new Error('DO tables cannot be removed with the schema editor.');
    }
    await configEditor.removeTable(editorOpts, tableName);
    json(res, 200, { ok: true, message: `Table '${tableName}' deleted.` });
    return;
  }

  // PUT /schema/tables/:name/rename — rename table
  if (
    method === 'PUT' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'rename' &&
    segments.length === 4
  ) {
    const tableName = segments[2];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);
    const newName = body.newName as string;
    const authorization = req.headers.authorization;

    if (!newName) throw new Error('newName is required.');
    if (!authorization) throw new Error('Admin authentication required.');

    const renamed = await renameBackingTable(opts, authorization, tableName, newName);
    try {
      await configEditor.renameTable(editorOpts, tableName, newName);
    } catch (err) {
      if (renamed) {
        try {
          await requestBackingTableRename(opts, authorization, tableName, newName, true);
        } catch {
          throw new Error('The config write failed and the backing table could not be restored.', { cause: err });
        }
      }
      throw err;
    }
    json(res, 200, { ok: true, message: `Table '${tableName}' renamed to '${newName}'.` });
    return;
  }

  // POST /schema/tables/:name/columns — add column
  if (
    method === 'POST' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'columns' &&
    segments.length === 4
  ) {
    const tableName = segments[2];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);
    const columnName = body.columnName as string;
    const fieldDef = body.fieldDef as SchemaField;

    if (!columnName) throw new Error('columnName is required.');
    if (!fieldDef?.type) throw new Error('fieldDef with type is required.');

    await configEditor.addColumn(editorOpts, tableName, columnName, fieldDef);
    json(res, 201, { ok: true, message: `Column '${columnName}' added to '${tableName}'.` });
    return;
  }

  // PUT /schema/tables/:name/columns/:col — update column
  if (
    method === 'PUT' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'columns' &&
    segments.length === 5
  ) {
    const tableName = segments[2];
    const columnName = segments[4];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);
    const fieldDef = body.fieldDef as Partial<SchemaField>;

    if (!fieldDef) throw new Error('fieldDef is required.');

    await configEditor.updateColumn(editorOpts, tableName, columnName, fieldDef);
    json(res, 200, { ok: true, message: `Column '${columnName}' updated in '${tableName}'.` });
    return;
  }

  // DELETE /schema/tables/:name/columns/:col — remove column
  if (
    method === 'DELETE' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'columns' &&
    segments.length === 5
  ) {
    const tableName = segments[2];
    const columnName = segments[4];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);

    await configEditor.removeColumn(editorOpts, tableName, columnName);
    json(res, 200, { ok: true, message: `Column '${columnName}' removed from '${tableName}'.` });
    return;
  }

  // POST /schema/tables/:name/indexes — add index
  if (
    method === 'POST' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'indexes' &&
    segments.length === 4
  ) {
    const tableName = segments[2];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);
    const indexDef = body.indexDef as IndexConfig;

    if (!indexDef?.fields) throw new Error('indexDef with fields is required.');

    await configEditor.addIndex(editorOpts, tableName, indexDef);
    json(res, 201, { ok: true, message: `Index added to '${tableName}'.` });
    return;
  }

  // DELETE /schema/tables/:name/indexes/:idx — remove index
  if (
    method === 'DELETE' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'indexes' &&
    segments.length === 5
  ) {
    const tableName = segments[2];
    const indexIdx = parseInt(segments[4], 10);
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);

    await configEditor.removeIndex(editorOpts, tableName, indexIdx);
    json(res, 200, { ok: true, message: `Index ${indexIdx} removed from '${tableName}'.` });
    return;
  }

  // PUT /schema/tables/:name/fts — set FTS fields
  if (
    method === 'PUT' &&
    segments[0] === 'schema' &&
    segments[1] === 'tables' &&
    segments[3] === 'fts' &&
    segments.length === 4
  ) {
    const tableName = segments[2];
    const body = await readBody(req);
    rejectOldSchemaSelectors(body);
    const fields = (body.fields as string[]) || [];

    await configEditor.setFts(editorOpts, tableName, fields);
    json(res, 200, { ok: true, message: `FTS fields updated for '${tableName}'.` });
    return;
  }

  // ─── Auth Settings Editing ───

  // GET /auth/settings — read current auth config
  if (
    method === 'GET' &&
    segments[0] === 'auth' &&
    segments[1] === 'settings' &&
    segments.length === 2
  ) {
    if (url.searchParams.has('target')) throw new Error('Auth environment targets have been removed.');
    const settings = readAuthSettings(loadSidecarConfig(opts));
    const oauthEditable = canEditOAuthSettings(opts.envFile);
    if (!oauthEditable) delete settings.oauth;
    json(res, 200, { ok: true, oauthEditable, ...settings });
    return;
  }

  // PUT /auth/settings — save auth config
  if (
    method === 'PUT' &&
    segments[0] === 'auth' &&
    segments[1] === 'settings' &&
    segments.length === 2
  ) {
    if (url.searchParams.has('target')) throw new Error('Auth environment targets have been removed.');
    const body = await readBody(req);
    const updatesOAuth = 'allowedOAuthProviders' in body || 'oauth' in body;
    if (updatesOAuth && !canEditOAuthSettings(opts.envFile)) {
      throw new Error('Start dev with a private writable --env-file to edit OAuth settings.');
    }
    const allowedOAuthProviders = Array.isArray(body.allowedOAuthProviders)
      ? body.allowedOAuthProviders.filter((provider): provider is string => typeof provider === 'string')
      : undefined;
    const session = body.session as Record<string, unknown> | undefined;
    const magicLink = body.magicLink as Record<string, unknown> | undefined;
    const emailOtp = body.emailOtp as Record<string, unknown> | undefined;
    const passkeys = body.passkeys as Record<string, unknown> | undefined;
    const oauth = body.oauth as Record<string, Record<string, unknown>> | undefined;
    const normalizedOAuth =
      oauth && typeof oauth === 'object'
        ? Object.fromEntries(
            Object.entries(oauth)
              .filter(([, value]) => value && typeof value === 'object')
              .map(([provider, value]) => [
                provider,
                {
                  clientId: typeof value.clientId === 'string' ? value.clientId : null,
                  clientSecret: typeof value.clientSecret === 'string' ? value.clientSecret : null,
                  issuer: typeof value.issuer === 'string' ? value.issuer : null,
                  scopes: Array.isArray(value.scopes)
                    ? value.scopes.filter((scope): scope is string => typeof scope === 'string')
                    : [],
                },
              ]),
          )
        : undefined;

    if (updatesOAuth && opts.envFile) syncOAuthSettings(opts.envFile, allowedOAuthProviders, normalizedOAuth);

    await configEditor.setAuthSettings(editorOpts, {
      emailAuth: typeof body.emailAuth === 'boolean' ? body.emailAuth : undefined,
      anonymousAuth: typeof body.anonymousAuth === 'boolean' ? body.anonymousAuth : undefined,
      allowedOAuthProviders,
      allowedRedirectUrls: Array.isArray(body.allowedRedirectUrls)
        ? body.allowedRedirectUrls.filter((url): url is string => typeof url === 'string')
        : undefined,
      session:
        session && typeof session === 'object'
          ? {
              accessTokenTTL:
                typeof session.accessTokenTTL === 'string' ? session.accessTokenTTL : null,
              refreshTokenTTL:
                typeof session.refreshTokenTTL === 'string' ? session.refreshTokenTTL : null,
              maxActiveSessions:
                typeof session.maxActiveSessions === 'number' ? session.maxActiveSessions : null,
            }
          : undefined,
      magicLink:
        magicLink && typeof magicLink === 'object'
          ? {
              enabled: typeof magicLink.enabled === 'boolean' ? magicLink.enabled : undefined,
              autoCreate:
                typeof magicLink.autoCreate === 'boolean' ? magicLink.autoCreate : undefined,
              tokenTTL: typeof magicLink.tokenTTL === 'string' ? magicLink.tokenTTL : null,
            }
          : undefined,
      emailOtp:
        emailOtp && typeof emailOtp === 'object'
          ? {
              enabled: typeof emailOtp.enabled === 'boolean' ? emailOtp.enabled : undefined,
              autoCreate:
                typeof emailOtp.autoCreate === 'boolean' ? emailOtp.autoCreate : undefined,
            }
          : undefined,
      passkeys:
        passkeys && typeof passkeys === 'object'
          ? {
              enabled: typeof passkeys.enabled === 'boolean' ? passkeys.enabled : undefined,
              rpName: typeof passkeys.rpName === 'string' ? passkeys.rpName : null,
              rpID: typeof passkeys.rpID === 'string' ? passkeys.rpID : null,
              origin: Array.isArray(passkeys.origin)
                ? passkeys.origin.filter((origin): origin is string => typeof origin === 'string')
                : undefined,
            }
          : undefined,
      oauth: normalizedOAuth,
    });

    json(res, 200, { ok: true, message: 'Auth settings updated.' });
    return;
  }

  // ─── Email Template Editing ───

  // PUT /email/templates — save email subject/template override (with optional locale)
  if (
    method === 'PUT' &&
    segments[0] === 'email' &&
    segments[1] === 'templates' &&
    segments.length === 2
  ) {
    const body = await readBody(req);
    const type = body.type as string;
    const locale = (body.locale as string | undefined) ?? 'en';
    const subject = body.subject as string | null | undefined;
    const template = body.template as string | null | undefined;

    if (!type) throw new Error('Email type is required.');

    // Handle subject
    if (subject !== undefined) {
      if (subject === null || subject === '') {
        if (locale === 'en') {
          await configEditor.removeEmailOverride(editorOpts, type, 'subject');
        } else {
          await configEditor.removeEmailOverrideForLocale(editorOpts, type, 'subject', locale);
        }
      } else {
        if (locale === 'en') {
          await configEditor.setEmailSubject(editorOpts, type, subject);
        } else {
          await configEditor.setEmailSubjectForLocale(editorOpts, type, locale, subject);
        }
      }
    }

    // Handle template
    if (template !== undefined) {
      if (template === null || template === '') {
        if (locale === 'en') {
          await configEditor.removeEmailOverride(editorOpts, type, 'template');
        } else {
          await configEditor.removeEmailOverrideForLocale(editorOpts, type, 'template', locale);
        }
      } else {
        if (locale === 'en') {
          await configEditor.setEmailTemplate(editorOpts, type, template);
        } else {
          await configEditor.setEmailTemplateForLocale(editorOpts, type, locale, template);
        }
      }
    }

    json(res, 200, { ok: true, message: `Email '${type}' (${locale}) config updated.` });
    return;
  }

  // GET /email/templates — read current email config
  if (
    method === 'GET' &&
    segments[0] === 'email' &&
    segments[1] === 'templates' &&
    segments.length === 2
  ) {
    // Re-read the full config to get email section
    try {
      const projectDir = resolve(opts.configPath, '..');
      const moduleUrl = pathToFileURL(resolve(opts.configPath)).href;
      const result = execTsxSync(
        [
          '-e',
          `(async()=>{const moduleUrl=process.argv[1];const mod=await import(moduleUrl);const d=mod.default??mod;const e=d.email??{};console.log(JSON.stringify({appName:e.appName||'FlareBase',subjects:e.subjects||{},templates:e.templates||{}}));})().catch((error)=>{console.error(error instanceof Error?error.message:String(error));process.exit(1);});`,
          moduleUrl,
        ],
        { cwd: projectDir, encoding: 'utf-8', timeout: 10000, stdio: ['pipe', 'pipe', 'ignore'], env: opts.readRuntimeEnv?.() },
      ).trim();
      const emailConfig = JSON.parse(result);
      json(res, 200, { ok: true, ...emailConfig });
    } catch {
      json(res, 200, { ok: true, appName: 'FlareBase', subjects: {}, templates: {} });
    }
    return;
  }

  json(res, 404, { code: 404, message: 'Not found.' });
}

// ─── Server ───

export function startSidecar(opts: SidecarOptions): Server {
  const server = createServer(async (req, res) => {
    // CORS headers (dashboard on :8787, sidecar on :8788)
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization',
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Auth: verify Admin JWT
      const authValid = await verifyAuth(req, opts);
      if (!authValid) {
        json(res, 401, { code: 401, message: 'Admin authentication required.' });
        return;
      }

      await handleRoute(req, res, opts);
    } catch (err) {
      const message = (err as Error).message || 'Internal error';
      json(res, 400, { code: 400, message });
    }
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.log(chalk.dim(`  📐 Schema Editor sidecar skipped (:${opts.port} already in use)`));
      return;
    }
    console.log(chalk.dim('  📐 Schema Editor sidecar skipped:'), sanitizeForLog(err.message));
  });

  server.listen(opts.port, '127.0.0.1', () => {
    console.log(chalk.dim(`  📐 Schema Editor sidecar on :${opts.port}`));
  });

  return server;
}
