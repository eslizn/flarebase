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
import chalk from 'chalk';
import * as joseLib from 'jose';
import * as configEditor from './config-editor.js';
import { loadConfigSafe } from './load-config.js';
import { readExplicitEnvFile } from './env-file.js';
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
    const response = await fetch(`http://127.0.0.1:${opts.workerPort}/admin/api/data/config-info`, {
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
    .sign(new TextEncoder().encode(opts.readRuntimeEnv?.().JWT_ADMIN_SECRET ?? opts.adminSecret));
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
