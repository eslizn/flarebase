import {
  resolvePluginFunctions,
  type AuthTrigger,
  type DbTrigger,
  type FlareBaseConfig,
  type FunctionDefinition,
  type FunctionTrigger,
  type HttpTrigger,
  type PluginInstance,
  type ScheduleTrigger,
  type StorageTrigger,
} from '@flarebase/shared';

// ─── Function Registry ───

/**
 * In-memory function registry.
 * Populated at Worker startup from bundled config.
 * Key: function name or function name + HTTP method, Value: FunctionDefinition.
 */
const functionRegistry = new Map<string, FunctionDefinition>();

const HTTP_REGISTRY_SEPARATOR = '::';
export const DEFAULT_HTTP_FUNCTION_BODY_LIMIT_BYTES = 1024 * 1024;
export const MAX_HTTP_FUNCTION_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

export function httpFunctionBodyLimit(definition: FunctionDefinition): number {
  return definition.maxRequestBodyBytes ?? DEFAULT_HTTP_FUNCTION_BODY_LIMIT_BYTES;
}

function buildRegistryKey(name: string, def: FunctionDefinition): string {
  if (def.trigger.type !== 'http') return name;
  const trigger = def.trigger as unknown as { method?: string };
  const method = (trigger.method || '*').toUpperCase();
  return `${name}${HTTP_REGISTRY_SEPARATOR}${method}`;
}

export function getRegistryName(key: string, def: FunctionDefinition): string {
  if (def.trigger.type !== 'http') return key;
  const separatorIndex = key.lastIndexOf(HTTP_REGISTRY_SEPARATOR);
  return separatorIndex === -1 ? key : key.slice(0, separatorIndex);
}

export function registerFunction(name: string, def: FunctionDefinition): void {
  if (!def || typeof def !== 'object' || !def.trigger) {
    const received =
      typeof def === 'function'
        ? 'a plain function'
        : `${typeof def} (${JSON.stringify(def)?.slice(0, 100)})`;
    throw new Error(
      `registerFunction('${name}'): expected a FunctionDefinition with a 'trigger' property, but received ${received}. ` +
        `Functions must use defineFunction() from '@flarebase/shared' and be exported as named HTTP method exports ` +
        `(e.g. export const GET = defineFunction(...)). See https://docs.flarebase.dev/functions for details.`,
    );
  }
  if (
    def.trigger.type === 'http'
    && def.maxRequestBodyBytes !== undefined
    && (
      !Number.isSafeInteger(def.maxRequestBodyBytes)
      || def.maxRequestBodyBytes < 0
      || def.maxRequestBodyBytes > MAX_HTTP_FUNCTION_BODY_LIMIT_BYTES
    )
  ) {
    throw new Error(
      `registerFunction('${name}'): maxRequestBodyBytes must be a safe integer from 0 to ${MAX_HTTP_FUNCTION_BODY_LIMIT_BYTES}.`,
    );
  }
  functionRegistry.set(buildRegistryKey(name, def), def);
}

const PLUGIN_STORAGE_HOOKS = new Set<StorageTrigger['event']>([
  'beforeUpload', 'afterUpload', 'beforeDownload', 'beforeDelete', 'afterDelete', 'onMetadataUpdate',
]);

const PLUGIN_AUTH_HOOKS = new Set<AuthTrigger['event']>([
  'beforeSignUp', 'afterSignUp', 'beforeSignIn', 'afterSignIn', 'onTokenRefresh',
  'beforePasswordReset', 'afterPasswordReset', 'beforeSignOut', 'afterSignOut',
  'onDeleteAccount', 'onEmailVerified',
]);

/** Register shared plugin functions without replacing existing app definitions. */
export function registerPluginFunctions(plugins?: readonly PluginInstance[]): void {
  if (!plugins?.length) return;
  const appNames = new Set<string>();
  for (const [key, definition] of functionRegistry) {
    appNames.add(getRegistryName(key, definition));
  }
  for (const [name, { definition }] of resolvePluginFunctions(plugins, appNames)) {
    registerFunction(name, definition);
  }
  for (const plugin of plugins) {
    for (const [event, handler] of Object.entries(plugin.hooks ?? {})) {
      if (typeof handler !== 'function') continue;
      let trigger: StorageTrigger | AuthTrigger;
      if (PLUGIN_STORAGE_HOOKS.has(event as StorageTrigger['event'])) {
        trigger = { type: 'storage', event: event as StorageTrigger['event'] };
      } else if (PLUGIN_AUTH_HOOKS.has(event as AuthTrigger['event'])) {
        trigger = { type: 'auth', event: event as AuthTrigger['event'] };
      } else {
        console.warn(`[FlareBase] Ignoring unknown plugin hook event '${event}' in plugin '${plugin.name}'.`);
        continue;
      }
      registerFunction(`__hook__/${plugin.name}/${event}`, { trigger, handler });
    }
  }
}

export function getFunctionPluginName(
  config: FlareBaseConfig,
  name: string,
  definition: FunctionDefinition,
): string | undefined {
  return config.plugins?.find(({ functions }) =>
    functions && Object.hasOwn(functions, name) && functions[name] === definition
  )?.name;
}

export function getRegisteredFunctions(): Map<string, FunctionDefinition> {
  return functionRegistry;
}

/** Clear all registered functions — used for test isolation. */
export function clearFunctionRegistry(): void {
  functionRegistry.clear();
}

export function getFunctionsByTrigger(
  type: FunctionTrigger['type'],
  match?: Partial<DbTrigger | AuthTrigger | StorageTrigger | ScheduleTrigger | HttpTrigger>,
): Array<{ name: string; definition: FunctionDefinition }> {
  const results: Array<{ name: string; definition: FunctionDefinition }> = [];
  for (const [key, def] of functionRegistry) {
    if (def.trigger.type !== type) continue;
    const name = getRegistryName(key, def);
    if (match) {
      let matched = true;
      for (const [key, value] of Object.entries(match)) {
        if (key === 'type') continue;
        if ((def.trigger as unknown as Record<string, unknown>)[key] !== value) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
    }
    results.push({ name, definition: def });
  }
  return results;
}

// ─── Route Pattern Matching (File-System Routing) ───

interface CompiledRoute {
  name: string;
  /** Matched HTTP path relative to /api/functions (trigger.path or route name). */
  path: string;
  definition: FunctionDefinition;
  /** HTTP method constraint — null means any method */
  method: string | null;
  /** Regex pattern for matching URL paths */
  pattern: RegExp;
  /** Ordered param names extracted from pattern */
  paramNames: string[];
  /** Whether this route has dynamic segments */
  isDynamic: boolean;
  /** Specificity score for ordering (higher = more specific) */
  specificity: number;
}

const compiledRoutes: CompiledRoute[] = [];

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeHttpRoutePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  return trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Compile a route name (e.g., 'users/[userId]/posts/[postId]') into a regex pattern.
 */
function compileRoutePattern(name: string): {
  pattern: RegExp;
  paramNames: string[];
  isDynamic: boolean;
} {
  const paramNames: string[] = [];
  let isDynamic = false;

  if (name === '' || name === '/') {
    return { pattern: /^$/, paramNames: [], isDynamic: false };
  }

  const segments = name.split('/');
  const regexParts: string[] = [];

  for (const segment of segments) {
    // Catch-all: [...slug]
    const catchAllMatch = segment.match(/^\[\.\.\.([^\]]+)\]$/);
    if (catchAllMatch) {
      paramNames.push(catchAllMatch[1]);
      regexParts.push('(.+)');
      isDynamic = true;
      continue;
    }

    // Dynamic param: [userId]
    const paramMatch = segment.match(/^\[([^\]]+)\]$/);
    if (paramMatch) {
      paramNames.push(paramMatch[1]);
      regexParts.push('([^/]+)');
      isDynamic = true;
      continue;
    }

    // Express-style dynamic param in custom trigger.path: :userId
    const colonParamMatch = segment.match(/^:([^/]+)$/);
    if (colonParamMatch) {
      paramNames.push(colonParamMatch[1]);
      regexParts.push('([^/]+)');
      isDynamic = true;
      continue;
    }

    // Static segment
    regexParts.push(escapeRegex(segment));
  }

  const pattern = new RegExp(`^${regexParts.join('/')}$`);
  return { pattern, paramNames, isDynamic };
}

/**
 * Calculate route specificity for ordering.
 * Static segments score higher than dynamic ones. More segments = higher score.
 */
function calculateSpecificity(name: string): number {
  if (name === '' || name === '/') return 0;
  const segments = name.split('/');
  let score = segments.length * 100;
  for (const seg of segments) {
    if (seg.match(/^\[\.\.\.([^\]]+)\]$/)) {
      score -= 50; // Catch-all is least specific
    } else if (seg.match(/^\[([^\]]+)\]$/) || seg.startsWith(':')) {
      score -= 10; // Dynamic param
    } else {
      score += 10; // Static segment bonus
    }
  }
  return score;
}

/**
 * Rebuild compiled routes from the function registry.
 * Must be called after all functions are registered (after initFunctionRegistry()).
 */
export function rebuildCompiledRoutes(): void {
  compiledRoutes.length = 0;
  const seenRoutes = new Map<string, string>();

  for (const [key, def] of functionRegistry) {
    if (def.trigger.type !== 'http') continue;
    const name = getRegistryName(key, def);

    const trigger = def.trigger as unknown as { type: string; method?: string; path?: string };
    const routePath = normalizeHttpRoutePath(trigger.path ?? name);
    const { pattern, paramNames, isDynamic } = compileRoutePattern(routePath);
    const routeKey = `${(trigger.method || '*').toUpperCase()}:${pattern.source}`;
    const previous = seenRoutes.get(routeKey);
    if (previous) {
      throw new Error(
        `HTTP route collision: '${name}' and '${previous}' both resolve to ` +
          `'/${routePath || ''}' for method ${(trigger.method || '*').toUpperCase()}.`,
      );
    }
    seenRoutes.set(routeKey, name);

    compiledRoutes.push({
      name,
      path: routePath,
      definition: def,
      method: trigger.method || null,
      pattern,
      paramNames,
      isDynamic,
      specificity: calculateSpecificity(routePath),
    });
  }

  // Sort by specificity (most specific first)
  compiledRoutes.sort((a, b) => b.specificity - a.specificity);
}

/**
 * Match a request path against compiled routes.
 * Returns the matched route and extracted params, or null if no match.
 */
export function matchRoute(
  path: string,
  method: string,
  options?: { decodeParams?: boolean },
): { route: CompiledRoute; params: Record<string, string> } | null {
  for (const route of compiledRoutes) {
    // Method check (skip if method doesn't match)
    if (route.method && route.method.toUpperCase() !== method.toUpperCase()) continue;

    const match = route.pattern.exec(path);
    if (!match) continue;

    // Extract params
    const params: Record<string, string> = {};
    for (let i = 0; i < route.paramNames.length; i++) {
      const rawValue = match[i + 1];
      if (options?.decodeParams === false) {
        params[route.paramNames[i]] = rawValue;
      } else {
        try {
          params[route.paramNames[i]] = decodeURIComponent(rawValue);
        } catch {
          params[route.paramNames[i]] = rawValue;
        }
      }
    }

    return { route, params };
  }

  return null;
}

/**
 * Whether the matched App Function owns Bearer-token validation for this
 * request. Only the canonical /api/functions route can opt into this behavior;
 * malformed paths and unmatched methods remain under FlareBase auth handling.
 */
export function usesCustomBearerAuth(pathname: string, method: string): boolean {
  const prefix = '/api/functions/';
  if (!pathname.startsWith(prefix)) return false;

  const encodedFunctionPath = pathname.slice(prefix.length);
  if (!encodedFunctionPath) return false;

  let functionPath: string;
  try {
    // Hono decodes the catch-all route parameter before functionsRoute calls
    // matchRoute. Mirror that behavior here so encoded separators cannot make
    // auth inspect one definition while dispatch executes another.
    functionPath = decodeURIComponent(encodedFunctionPath);
  } catch {
    return false;
  }

  return matchRoute(functionPath, method, { decodeParams: false })?.route.definition.customBearerAuth === true;
}

/**
 * Check if a route exists for a given path (any method).
 * Used for 405 detection.
 */
export function routeExistsForPath(path: string): boolean {
  for (const route of compiledRoutes) {
    if (route.pattern.test(path)) return true;
  }
  return false;
}

// ─── Middleware Registry ───

const middlewareRegistry = new Map<string, (context: unknown) => Promise<unknown>>();

/**
 * Register a directory middleware handler.
 * @param dirPath Directory path relative to functions/ (empty string = root)
 * @param handler Middleware handler (default export)
 */
export function registerMiddleware(
  dirPath: string,
  handler: { default?: (ctx: unknown) => Promise<unknown> } | ((ctx: unknown) => Promise<unknown>),
): void {
  const fn =
    typeof handler === 'function'
      ? handler
      : ((handler.default ?? handler) as (ctx: unknown) => Promise<unknown>);
  middlewareRegistry.set(dirPath, fn);
}

/** Clear middleware registry — used for test isolation. */
export function clearMiddlewareRegistry(): void {
  middlewareRegistry.clear();
}

/**
 * Get middleware chain for a given function path.
 * Returns middlewares ordered from root to most specific directory.
 *
 * Example: for function 'admin/users/[userId]':
 *   1. middleware at '' (root)
 *   2. middleware at 'admin'
 *   3. middleware at 'admin/users'
 */
export function getMiddlewareChain(
  functionName: string,
): Array<(context: unknown) => Promise<unknown>> {
  const chain: Array<(context: unknown) => Promise<unknown>> = [];

  // Check root middleware
  const rootMw = middlewareRegistry.get('');
  if (rootMw) chain.push(rootMw);

  // Check each directory level
  if (functionName) {
    const parts = functionName.split('/');
    let dirPath = '';
    // Iterate directory parts (all segments except the last, which is the file)
    for (let i = 0; i < parts.length - 1; i++) {
      dirPath = dirPath ? `${dirPath}/${parts[i]}` : parts[i];
      const mw = middlewareRegistry.get(dirPath);
      if (mw) chain.push(mw);
    }
  }

  return chain;
}

/**
 * Wrap a method-export handler (from named export like GET, POST) into a FunctionDefinition.
 * Called by generated registry code.
 */
export function wrapMethodExport(
  handler:
    | FunctionDefinition
    | {
        handler?: (ctx: unknown) => Promise<unknown>;
        auth?: FunctionDefinition['auth'];
        rateLimit?: FunctionDefinition['rateLimit'];
        captcha?: boolean;
        customBearerAuth?: boolean;
        maxRequestBodyBytes?: number;
        trigger?: { path?: string };
      }
    | ((ctx: unknown) => Promise<unknown>),
  method: string,
  runtimeTrigger?: { path?: string },
): FunctionDefinition {
  if (
    method === '*' &&
    handler &&
    typeof handler === 'object' &&
    'handler' in handler &&
    'trigger' in handler &&
    handler.trigger &&
    typeof handler.trigger === 'object' &&
    'type' in handler.trigger
  ) {
    return handler as FunctionDefinition;
  }

  // handler can be: raw function, or { handler, auth?, rateLimit?, captcha? } from defineFunction()
  let fn: (ctx: unknown) => Promise<unknown>;
  let auth: FunctionDefinition['auth'] | undefined;
  let rateLimit: FunctionDefinition['rateLimit'] | undefined;
  let captcha: boolean | undefined;
  let customBearerAuth: boolean | undefined;
  let maxRequestBodyBytes: number | undefined;
  let path: string | undefined;

  if (typeof handler === 'function') {
    fn = handler;
  } else if (handler && typeof handler === 'object') {
    fn = (handler.handler ?? handler) as unknown as (ctx: unknown) => Promise<unknown>;
    auth = handler.auth;
    rateLimit = handler.rateLimit;
    captcha = handler.captcha;
    customBearerAuth = handler.customBearerAuth;
    maxRequestBodyBytes = handler.maxRequestBodyBytes;
    if (
      'trigger' in handler &&
      handler.trigger &&
      typeof handler.trigger === 'object' &&
      'path' in handler.trigger
    ) {
      const triggerPath = handler.trigger.path;
      path = typeof triggerPath === 'string' ? triggerPath : undefined;
    }
  } else {
    fn = handler as (ctx: unknown) => Promise<unknown>;
  }

  return {
    trigger: {
      type: 'http',
      ...(method === '*' ? {} : { method: method as HttpTrigger['method'] }),
      ...(runtimeTrigger?.path ? { path: runtimeTrigger.path } : path ? { path } : {}),
    },
    ...(auth !== undefined ? { auth } : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
    captcha,
    customBearerAuth,
    maxRequestBodyBytes,
    handler: fn,
  };
}
