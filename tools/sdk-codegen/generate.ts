#!/usr/bin/env tsx
/**
 * TypeScript SDK Core auto-generator.
 *
 * Reads /openapi.json and generates typed Core API interfaces + HTTP implementations
 * and client wrapper methods for the TypeScript SDK.
 *
 * Usage:
 *   npx tsx tools/sdk-codegen/generate.ts
 *
 * Architecture:
 *   OpenAPI Spec → Core Interface (generated) + HTTP Implementation (generated)
 *                    ↓
 *   Wrapper (hand-written DX code, e.g. QueryBuilder) calls Core methods
 */

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');

// ─── Types ──────────────────────────────────────────────────────────────────

interface OpenAPISpec {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, OperationObject>>;
}

interface OperationObject {
  operationId?: string;
  summary?: string;
  tags?: string[];
  parameters?: Array<{
    name: string;
    in: string;
    required?: boolean;
    schema?: { type: string };
  }>;
  requestBody?: {
    content?: Record<string, { schema?: unknown }>;
  };
  responses?: Record<string, unknown>;
}

interface MethodDef {
  operationId: string;
  method: string;
  path: string;
  summary: string;
  hasBody: boolean;
  hasQuery: boolean;
  /** Endpoint gained optional request input after shipping an inputless Core method. */
  preserveInputlessCall: boolean;
  isHead: boolean;   // HEAD requests return no body — special handling needed
  params: string[];  // path parameters
}

/**
 * These operations shipped as inputless Core methods before their optional
 * OpenAPI inputs were documented. Generators must keep that exact call shape
 * while exposing the new query/body form.
 */
const INPUTLESS_COMPAT_OPERATION_IDS = new Set([
  'oauthRedirect',
  'oauthLinkStart',
]);

interface PathDef {
  operationId: string;
  path: string;
  params: string[];
}

interface LangConfig {
  core?: string;
  admin?: string;
  stripApiPrefix?: boolean;
}

// ─── Load Config & Spec ─────────────────────────────────────────────────────

const config = JSON.parse(readFileSync(resolve(__dirname, 'config.json'), 'utf-8'));
const specPath = resolve(ROOT, config.specPath);
let spec: OpenAPISpec;
try {
  spec = JSON.parse(readFileSync(specPath, 'utf-8'));
} catch {
  console.error(`Failed to load spec from ${specPath}`);
  process.exit(1);
}

// ─── Name Conversion Utilities ──────────────────────────────────────────────

/** camelCase → PascalCase */
function toPascalCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** camelCase → SCREAMING_SNAKE_CASE */
function toScreamingSnake(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

// ─── Extract Methods by Tag ─────────────────────────────────────────────────

function extractMethods(): Map<string, MethodDef[]> {
  const byTag = new Map<string, MethodDef[]>();

  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!['get', 'post', 'put', 'delete', 'patch', 'head'].includes(method)) continue;
      const operation = op as OperationObject;
      const tag = operation.tags?.[0] ?? 'untagged';
      const targetKey = config.tagMapping[tag] ?? tag;

      if (!byTag.has(targetKey)) byTag.set(targetKey, []);

      // Extract path parameters
      const pathParams = (path.match(/\{(\w+)\}/g) || []).map(p => p.replace(/[{}]/g, ''));

      byTag.get(targetKey)!.push({
        operationId: operation.operationId ?? `${method}_${path}`,
        method: method.toUpperCase(),
        path,
        summary: operation.summary ?? '',
        hasBody: !!operation.requestBody,
        hasQuery: !!(operation.parameters?.some(p => p.in === 'query')),
        preserveInputlessCall: INPUTLESS_COMPAT_OPERATION_IDS.has(operation.operationId ?? ''),
        isHead: method === 'head',
        params: pathParams,
      });
    }
  }

  return byTag;
}

/** Extract unique paths for Path Constants generation (deduped by operationId).
 *  Multiple HTTP methods on the same path each get their own path constant
 *  (e.g. download_file, check_file_exists, delete_file all share /storage/{bucket}/{key}).
 */
function extractAllPaths(): PathDef[] {
  const seen = new Map<string, PathDef>();
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!['get', 'post', 'put', 'delete', 'patch', 'head'].includes(method)) continue;
      const operation = op as OperationObject;
      const opId = operation.operationId ?? `${method}_${path}`;
      if (seen.has(opId)) continue;
      const pathParams = (path.match(/\{(\w+)\}/g) || []).map(p => p.replace(/[{}]/g, ''));
      seen.set(opId, { operationId: opId, path, params: pathParams });
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.path.localeCompare(b.path));
}

// ─── TypeScript Generator ───────────────────────────────────────────────────

function generateTypeScript(tag: string, methods: MethodDef[]): string {
  const lines: string[] = [];

  lines.push(`/**`);
  lines.push(` * Auto-generated ${tag} API Core — DO NOT EDIT.`);
  lines.push(` * Regenerate: npx tsx tools/sdk-codegen/generate.ts`);
  lines.push(` * Source: openapi.json (${spec.info.version})`);
  lines.push(` */`);
  lines.push(``);
  lines.push(`// ─── Interface ─────────────────────────────────────────────────────────────`);
  lines.push(``);

  const interfaceName = tag === 'admin' ? 'GeneratedAdminApi' : 'GeneratedDbApi';
  const className = tag === 'admin' ? 'DefaultAdminApi' : 'DefaultDbApi';

  // Interface
  lines.push(`export interface ${interfaceName} {`);
  for (const m of methods) {
    const args = tsBuildArgs(m);
    const returnType = m.isHead ? 'Promise<boolean>' : 'Promise<unknown>';
    lines.push(`  /** ${m.summary} — ${m.method} ${m.path} */`);
    lines.push(`  ${m.operationId}(${args}): ${returnType};`);
  }
  lines.push(`}`);
  lines.push(``);

  // Implementation
  lines.push(`// ─── Implementation ────────────────────────────────────────────────────────`);
  lines.push(``);
  const hasHead = methods.some(m => m.isHead);
  lines.push(`export interface HttpTransport {`);
  lines.push(`  request<T>(method: string, path: string, options?: {`);
  lines.push(`    query?: Record<string, string>;`);
  lines.push(`    body?: unknown;`);
  lines.push(`  }): Promise<T>;`);
  if (hasHead) {
    lines.push(`  /** HEAD request — returns true if 2xx, false otherwise (no body parsing) */`);
    lines.push(`  head(path: string): Promise<boolean>;`);
  }
  lines.push(`}`);
  lines.push(``);
  lines.push(`export class ${className} implements ${interfaceName} {`);
  lines.push(`  constructor(private readonly transport: HttpTransport) {}`);
  lines.push(``);

  for (const m of methods) {
    const args = tsBuildArgs(m);
    const pathExpr = tsBuildPath(m);

    if (m.isHead) {
      // HEAD methods return boolean (exists/not-exists), no body
      lines.push(`  async ${m.operationId}(${args}): Promise<boolean> {`);
      lines.push(`    return this.transport.head(${pathExpr});`);
    } else {
      lines.push(`  async ${m.operationId}(${args}): Promise<unknown> {`);
      if (m.hasBody && m.hasQuery) {
        lines.push(`    return this.transport.request('${m.method}', ${pathExpr}, { body, query });`);
      } else if (m.hasBody) {
        if (m.preserveInputlessCall) {
          lines.push(`    return body === undefined`);
          lines.push(`      ? this.transport.request('${m.method}', ${pathExpr})`);
          lines.push(`      : this.transport.request('${m.method}', ${pathExpr}, { body });`);
        } else {
          lines.push(`    return this.transport.request('${m.method}', ${pathExpr}, { body });`);
        }
      } else if (m.hasQuery) {
        if (m.preserveInputlessCall) {
          lines.push(`    return query === undefined`);
          lines.push(`      ? this.transport.request('${m.method}', ${pathExpr})`);
          lines.push(`      : this.transport.request('${m.method}', ${pathExpr}, { query });`);
        } else {
          lines.push(`    return this.transport.request('${m.method}', ${pathExpr}, { query });`);
        }
      } else {
        lines.push(`    return this.transport.request('${m.method}', ${pathExpr});`);
      }
    }
    lines.push(`  }`);
    lines.push(``);
  }

  lines.push(`}`);
  lines.push(``);

  return lines.join('\n');
}

function tsBuildArgs(m: MethodDef): string {
  const args: string[] = [];
  for (const param of m.params) {
    args.push(`${param}: string`);
  }
  if (m.hasBody) args.push(m.preserveInputlessCall ? 'body?: unknown' : 'body: unknown');
  if (m.hasQuery) args.push(m.preserveInputlessCall ? 'query?: Record<string, string>' : 'query: Record<string, string>');
  return args.join(', ');
}

function tsBuildPath(m: MethodDef): string {
  if (m.params.length === 0) return `'${m.path}'`;
  let path = m.path;
  for (const param of m.params) {
    const encodedExpr = param === 'key' && m.path.includes('/storage/')
      ? `${param}.split('/').map(encodeURIComponent).join('/')`
      : `encodeURIComponent(${param})`;
    path = path.replace(`{${param}}`, `\${${encodedExpr}}`);
  }
  return `\`${path}\``;
}

// ─── Generator Dispatch ─────────────────────────────────────────────────────

type GeneratorFn = (tag: string, methods: MethodDef[]) => string;

const generators: Record<string, GeneratorFn> = {
  typescript: generateTypeScript,
};

// ─── Path Constants Generators ──────────────────────────────────────────────

function generatePathsTypeScript(paths: PathDef[]): string {
  const lines: string[] = [];
  lines.push(`// ─── Path Constants ────────────────────────────────────────────────────────`);
  lines.push(``);
  lines.push(`export class ApiPaths {`);
  for (const p of paths) {
    if (p.params.length === 0) {
      lines.push(`  static readonly ${toScreamingSnake(p.operationId)} = '${p.path}';`);
    } else {
      const args = p.params.map(param => `${param}: string`).join(', ');
      let tmpl = p.path;
      for (const param of p.params) {
        const encodedExpr = param === 'key' && p.path.includes('/storage/')
          ? `${param}.split('/').map(encodeURIComponent).join('/')`
          : `encodeURIComponent(${param})`;
        tmpl = tmpl.replace(`{${param}}`, `\${${encodedExpr}}`);
      }
      lines.push(`  static ${p.operationId}(${args}) { return \`${tmpl}\`; }`);
    }
  }
  lines.push(`}`);
  lines.push(``);
  return '\n' + lines.join('\n');
}

/** Append ApiPaths block into generated core content */
function appendPathsBlock(lang: string, content: string, paths: PathDef[]): string {
  if (lang === 'typescript') {
    return content + generatePathsTypeScript(paths);
  }
  return content;
}

// ─── Client Wrapper Types ────────────────────────────────────────────────────

interface WrapperMethodConfig {
  op: string;
  name: string;
}

interface WrapperGroupConfig {
  doc: string;
  methods: WrapperMethodConfig[];
}

interface WrapperConfigFile {
  description: string;
  groups: Record<string, WrapperGroupConfig>;
}

interface ResolvedWrapperMethod {
  wrapperName: string;
  coreName: string;
  method: MethodDef;
}

interface ResolvedWrapperGroup {
  groupName: string;
  doc: string;
  methods: ResolvedWrapperMethod[];
}

// Load wrapper config
const wrapperConfig: WrapperConfigFile = JSON.parse(
  readFileSync(resolve(__dirname, 'wrapper-config.json'), 'utf-8'),
);

/** Resolve wrapper config against extracted spec methods */
function resolveWrappers(methodsByTag: Map<string, MethodDef[]>): ResolvedWrapperGroup[] {
  const methodMap = new Map<string, MethodDef>();
  for (const methods of methodsByTag.values()) {
    for (const m of methods) {
      methodMap.set(m.operationId, m);
    }
  }

  const groups: ResolvedWrapperGroup[] = [];
  for (const [groupName, groupConfig] of Object.entries(wrapperConfig.groups)) {
    const methods: ResolvedWrapperMethod[] = [];
    for (const wm of groupConfig.methods) {
      const method = methodMap.get(wm.op);
      if (method) {
        methods.push({ wrapperName: wm.name, coreName: wm.op, method });
      } else {
        console.warn(`  ⚠️  Wrapper '${wm.name}' → operationId '${wm.op}' not found in spec`);
      }
    }
    if (methods.length > 0) {
      groups.push({ groupName, doc: groupConfig.doc, methods });
    }
  }
  return groups;
}

// ─── Wrapper Generators ─────────────────────────────────────────────────────

/** Helper: build call arguments list (variable names only, no types) */
function wrapperCallArgs(m: MethodDef, transform: (s: string) => string = s => s, bodyName = 'body', queryName = 'query'): string[] {
  const args: string[] = m.params.map(transform);
  if (m.hasBody) args.push(bodyName);
  if (m.hasQuery) args.push(queryName);
  return args;
}

function generateWrappersTS(groups: ResolvedWrapperGroup[]): string {
  const lines: string[] = [];
  lines.push(`/**`);
  lines.push(` * Auto-generated client wrapper methods — DO NOT EDIT.`);
  lines.push(` * Regenerate: npx tsx tools/sdk-codegen/generate.ts`);
  lines.push(` * Source: wrapper-config.json + openapi.json (${spec.info.version})`);
  lines.push(` *`);
  lines.push(` * These classes provide user-friendly method names that delegate`);
  lines.push(` * to GeneratedDbApi core methods. Extend or compose in hand-written`);
  lines.push(` * client code to add side effects (token management, etc.).`);
  lines.push(` */`);
  lines.push(``);
  lines.push(`import type { GeneratedDbApi } from './api-core.js';`);
  lines.push(``);

  for (const group of groups) {
    const className = `Generated${toPascalCase(group.groupName)}Methods`;
    lines.push(`/** ${group.doc} */`);
    lines.push(`export class ${className} {`);
    lines.push(`  constructor(protected core: GeneratedDbApi) {}`);
    lines.push(``);

    for (const wm of group.methods) {
      const m = wm.method;
      const args = tsBuildArgs(m);
      const callArgs = wrapperCallArgs(m);
      const returnType = m.isHead ? 'Promise<boolean>' : 'Promise<unknown>';

      lines.push(`  /** ${m.summary} */`);
      lines.push(`  async ${wm.wrapperName}(${args}): ${returnType} {`);
      lines.push(`    return this.core.${wm.coreName}(${callArgs.join(', ')});`);
      lines.push(`  }`);
      lines.push(``);
    }

    lines.push(`}`);
    lines.push(``);
  }

  return lines.join('\n');
}

/** Dispatch table for wrapper generators */
const wrapperGenerators: Record<string, (groups: ResolvedWrapperGroup[]) => string> = {
  typescript: generateWrappersTS,
};

// ─── Main ───────────────────────────────────────────────────────────────────

function main() {
  const methodsByTag = extractMethods();
  const allPaths = extractAllPaths();

  if (methodsByTag.size === 0) {
    console.log('No methods found in spec. Convert more routes to createRoute() first.');
    process.exit(0);
  }

  console.log(`📍 ${allPaths.length} unique paths for ApiPaths constants`);

  let totalFiles = 0;

  for (const [lang, langConfig] of Object.entries(config.languages as Record<string, LangConfig>)) {
    console.log(`\n📦 ${lang}`);

    const generator = generators[lang];
    if (!generator) {
      console.log(`  ⚠️  No generator for '${lang}', skipping.`);
      continue;
    }

    for (const [tag, methods] of methodsByTag) {
      const outputPath = (langConfig as Record<string, string>)[tag];
      if (!outputPath) {
        console.log(`  ⚠️  No output path for tag '${tag}', skipping.`);
        continue;
      }

      const fullPath = resolve(ROOT, outputPath);
      mkdirSync(dirname(fullPath), { recursive: true });

      let content = generator(tag, methods);
      // Append ApiPaths to core files only
      if (tag === 'core' && allPaths.length > 0) {
        content = appendPathsBlock(lang, content, allPaths);
      }
      writeFileSync(fullPath, content, 'utf-8');
      const pathsSuffix = tag === 'core' ? ' + ApiPaths' : '';
      console.log(`  ✅ ${outputPath} (${methods.length} methods${pathsSuffix})`);
      totalFiles++;
    }
  }

  // ─── Wrapper Generation ──────────────────────────────────────────────────
  const wrapperGroups = resolveWrappers(methodsByTag);

  if (wrapperGroups.length > 0) {
    const totalWrapperMethods = wrapperGroups.reduce((sum, g) => sum + g.methods.length, 0);
    console.log(`\n🎯 Client Wrappers: ${wrapperGroups.length} groups, ${totalWrapperMethods} methods`);

    const wrapperPaths = config.wrappers as Record<string, string> | undefined;
    if (wrapperPaths) {
      for (const [lang, outputPath] of Object.entries(wrapperPaths)) {
        const generator = wrapperGenerators[lang];
        if (!generator) {
          console.log(`  ⚠️  No wrapper generator for '${lang}', skipping.`);
          continue;
        }

        const fullPath = resolve(ROOT, outputPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, generator(wrapperGroups), 'utf-8');
        console.log(`  ✅ ${outputPath}`);
        totalFiles++;
      }
    }
  }

  console.log(`\n✅ Done. Generated ${totalFiles} files for ${Object.keys(config.languages).length} language(s).`);
}

main();
