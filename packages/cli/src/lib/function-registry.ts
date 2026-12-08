import {
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { resolvePluginFunctions, type PluginInstance } from '@flarebase/shared';
import { inspectFileFunctionDefinitions, type ScannedScheduleTrigger } from './managed-schedules.js';

/**
 * Scanned function metadata from file-system routing.
 */
export interface ScannedFunction {
  /** Route name derived from file path (e.g., 'users/[userId]/profile'). */
  name: string;
  /** Relative file path from functions/ (e.g., 'users/[userId]/profile.ts'). */
  relativePath: string;
  /** Named HTTP method exports found (e.g., ['GET', 'POST']). */
  methods: string[];
  /** Whether this file has a default export. */
  hasDefaultExport: boolean;
  /** Whether this file exports module-level trigger metadata. */
  hasTriggerExport?: boolean;
  /** Named `export const X = defineFunction(...)` exports (non-HTTP functions, e.g. DB triggers). */
  definedFunctionExports?: string[];
  /** Statically verified schedule definitions exported by this file. */
  scheduleTriggers?: ScannedScheduleTrigger[];
  /** Whether this is a middleware file (_middleware.ts). */
  isMiddleware: boolean;
}

/**
 * Build a route name from a relative file path.
 * - Strip .ts extension
 * - Strip /index → parent path
 * - Strip (group) parenthesis directories from URL path
 * - Preserve [param] and [...slug] segments
 */
export function buildRouteName(relPath: string): string {
  let name = relPath.replace(/\.ts$/, '');
  if (name === 'index') return '';
  name = name.replace(/\/index$/, '');
  name = name.replace(/\(([^)]+)\)\//g, '');
  name = name.replace(/^\(([^)]+)\)$/, '');
  return name;
}

/** Inspect actual declarations, not example export syntax in comments or strings. */
export const detectExports = inspectFileFunctionDefinitions;

/**
 * Scan functions/ directory recursively for .ts files.
 * Returns array of ScannedFunction with file-system routing metadata.
 * - Directory structure maps to URL paths (SvelteKit-style)
 * - Files starting with _ are ignored (except _middleware.ts)
 * - (group) directories are stripped from URL paths
 * - [param] and [...slug] segments are preserved for dynamic routing
 */
export function scanFunctions(functionsDir: string): ScannedFunction[] {
  const results: ScannedFunction[] = [];

  function scan(dir: string) {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('_')) continue;
        scan(fullPath);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;

      if (entry.name === '_middleware.ts') {
        const relPath = relative(functionsDir, fullPath).replace(/\\/g, '/');
        const middlewareDir = relPath.replace(/_middleware\.ts$/, '').replace(/\/$/, '');
        results.push({
          name: middlewareDir ? `${middlewareDir}/_middleware` : '_middleware',
          relativePath: relPath,
          methods: [],
          hasDefaultExport: true,
          isMiddleware: true,
        });
        continue;
      }

      if (entry.name.startsWith('_')) continue;

      const relPath = relative(functionsDir, fullPath).replace(/\\/g, '/');
      const routeName = buildRouteName(relPath);
      results.push({
        name: routeName,
        relativePath: relPath,
        ...detectExports(fullPath),
        isMiddleware: false,
      });
    }
  }

  scan(functionsDir);
  return results;
}

/**
 * Validate that route names don't conflict.
 */
export function validateRouteNames(functions: ScannedFunction[], plugins?: readonly PluginInstance[]): void {
  const seen = new Map<string, string>();
  const registeredNames = new Set<string>();
  for (const fn of functions) {
    if (fn.isMiddleware) continue;
    const key = fn.name;
    if (seen.has(key)) {
      throw new Error(
        `Route name conflict: '${key}' is defined by multiple files:\n` +
          `  - functions/${seen.get(key)}\n` +
          `  - functions/${fn.relativePath}\n` +
          'Rename one of the files to resolve the conflict.',
      );
    }
    seen.set(key, fn.relativePath);
    if (fn.methods.length > 0 || fn.hasDefaultExport) registeredNames.add(fn.name || '/');
    for (const exportName of fn.definedFunctionExports ?? []) {
      registeredNames.add(`${fn.name || '/'}#${exportName}`);
    }
  }
  resolvePluginFunctions(plugins, registeredNames);
}

/**
 * Generate the Lazy Import registry file (_functions-registry.ts).
 * Supports file-system routing with named method exports and middleware.
 */
export function generateFunctionRegistry(
  functions: ScannedFunction[],
  outputPath: string,
  options?: {
    configImportPath?: string;
    functionsImportBasePath?: string;
    resolveFunctionImportPath?: (fn: ScannedFunction, baseImportPath: string) => string;
  },
): void {
  const imports: string[] = [];
  const registrations: string[] = [];
  const middlewareRegistrations: string[] = [];
  const configImportPath = options?.configImportPath ?? '../../../../flarebase.config.ts';
  const functionsImportBasePath =
    options?.functionsImportBasePath ??
    relative(dirname(outputPath), join(dirname(outputPath), '..', '..', '..', '..', 'functions'))
      .replace(/\\/g, '/');
  const resolveFunctionImportPath = options?.resolveFunctionImportPath
    ?? ((fn: ScannedFunction, baseImportPath: string) => `${baseImportPath}/${fn.relativePath}`);

  for (const [index, fn] of functions.entries()) {
    // Import bindings are code identifiers; original paths and route names are data.
    const moduleName = `route${index}`;
    const importPath = JSON.stringify(resolveFunctionImportPath(fn, functionsImportBasePath));
    if (fn.isMiddleware) {
      imports.push(`import ${moduleName} from ${importPath};`);
      const middlewareDir = fn.relativePath.replace(/\/?_middleware\.ts$/, '');
      middlewareRegistrations.push(`  registerMiddleware(${JSON.stringify(middlewareDir)}, ${moduleName});`);
      continue;
    }

    const namedDefinitions = fn.definedFunctionExports ?? [];
    if (!fn.methods.length && !fn.hasDefaultExport && !namedDefinitions.length) continue;
    imports.push(`import * as ${moduleName} from ${importPath};`);
    const route = fn.name || '/';
    const routeKey = JSON.stringify(route);
    for (const method of fn.methods) {
      const triggerArg = fn.hasTriggerExport ? `, ${moduleName}.trigger` : '';
      registrations.push(
        `  registerFunction(${routeKey}, wrapMethodExport(${moduleName}.${method}, '${method}'${triggerArg}));`,
      );
    }
    if (fn.hasDefaultExport) {
      const definition = `wrapMethodExport(${moduleName}.default, '*')`;
      if (fn.methods.length) {
        // Named methods own this file's HTTP routes; keep any non-HTTP default trigger.
        registrations.push(`  const ${moduleName}Default = ${definition};`,
          `  if (${moduleName}Default.trigger.type !== 'http') registerFunction(${routeKey}, ${moduleName}Default);`);
      } else {
        registrations.push(`  registerFunction(${routeKey}, ${definition});`);
      }
    }
    for (const exportName of namedDefinitions) {
      registrations.push(
        `  registerFunction(${JSON.stringify(`${route}#${exportName}`)}, ${moduleName}.${exportName} as FunctionDefinition);`,
      );
    }
  }

  const content = `/**
 * Auto-generated function registry.
 * DO NOT EDIT — regenerated on each deploy.
 * Generated at: ${new Date().toISOString()}
 */
import type { FunctionDefinition } from '@flarebase/shared';
import { registerFunction, registerPluginFunctions, registerMiddleware, wrapMethodExport, rebuildCompiledRoutes } from './lib/functions.js';
import { parseConfig } from './lib/runtime-config.js';
import { RoomsDO } from './durable-objects/rooms-do.js';
import config from ${JSON.stringify(configImportPath)};

${imports.join('\n')}

export function initFunctionRegistry(): void {
${middlewareRegistrations.join('\n')}
${registrations.join('\n')}

  const keepBundled = [config, registerMiddleware, RoomsDO];
  void keepBundled;
  registerPluginFunctions(parseConfig().plugins);

  // Compile route patterns for file-system routing (dynamic params, catch-all, specificity ordering)
  rebuildCompiledRoutes();
}
`;

  const outputDir = join(outputPath, '..');
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }
  writeFileSync(outputPath, content, 'utf-8');
}
