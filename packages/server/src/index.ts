import { Hono } from 'hono';
import {
  type HomepageConfig,
  type HomepageHandler,
} from '@flarebase/shared';
import type { HonoEnv } from './lib/hono.js';
import { handleRouteError } from './lib/errors.js';
import type { OpenApiSpec } from './lib/openapi.js';
import type { Env } from './types.js';
import type { FrontendConfigLike } from './lib/frontend-config.js';
import { ensureServerStartup } from './lib/runtime-startup.js';
import { parseConfig } from './lib/runtime-config.js';
import { hydrateRuntimeSettings } from './lib/runtime-settings.js';
import { SERVER_VERSION } from './lib/version.js';
import { resolveRouteDomain, routeDomains, type RouteDomain } from './lib/route-domains.js';
import { corsMiddleware } from './middleware/cors.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import { errorHandlerMiddleware } from './middleware/error-handler.js';
import { internalGuardMiddleware } from './middleware/internal-guard.js';
import { authMiddleware } from './middleware/auth.js';
import { loggerMiddleware } from './middleware/logger.js';
import { createAdminAssetRequest } from './lib/admin-assets.js';
import { isAdminEnabled, resolveAdminFaviconTarget, resolveAdminRedirectTarget } from './lib/admin-routing.js';
import { applyFrontendAssetHeaders, createFrontendAssetRequest } from './lib/frontend-assets.js';

// ─── DO Re-exports (wrangler needs exports from main entry) ───
export { DatabaseLiveDO } from './durable-objects/database-live-do.js';
export { AuthDO } from './durable-objects/auth-do.js';
export { RoomsDO } from './durable-objects/rooms-do.js';
export { TableStorageDO } from './durable-objects/table-storage-do.js';
export { LogsDO } from './durable-objects/logs-do.js';
export { ActorDO } from './durable-objects/actor-do.js';

const FRONTEND_ASSET_REDIRECT_STATUSES = new Set([301, 302, 307, 308]);
const FRONTEND_ASSET_REDIRECT_LIMIT = 4;

const domainAppPromises = new Map<RouteDomain, Promise<Hono<HonoEnv>>>();
let openApiSpecBuilderPromise: Promise<(origin: string) => OpenApiSpec> | null = null;

function assetUnavailableMessage(
  assetName: 'admin dashboard' | 'frontend bundle' | 'harness assets',
): string {
  const label = `${assetName[0].toUpperCase()}${assetName.slice(1)}`;
  const verb = assetName === 'harness assets' ? 'are' : 'is';
  return `${label} ${verb} not deployed for this worker. Deploy the assets bundle or configure ADMIN_ORIGIN if they are hosted elsewhere.`;
}

function notFoundResponse(
  c: { req: { url: string }; json: (data: unknown, status: 404) => Response },
): Response {
  return c.json({
    code: 404,
    message: `Path '${new URL(c.req.url).pathname}' was not found on this FlareBase server.`,
  }, 404);
}

function homepageHeadersWithDefaults(
  configured: Record<string, string> | undefined,
  defaultContentType?: string,
): Headers {
  const headers = new Headers(configured);
  if (defaultContentType && !headers.has('content-type')) {
    headers.set('content-type', defaultContentType);
  }
  return headers;
}

async function renderHomepageResponse(
  homepage: HomepageConfig | HomepageHandler,
  request: Request,
  env: Env,
): Promise<Response> {
  const isHead = request.method.toUpperCase() === 'HEAD';
  const cfg: HomepageConfig = typeof homepage === 'function' ? { handler: homepage } : homepage;

  if (cfg.handler) {
    const result = await cfg.handler({
      request,
      env: env as unknown as Record<string, unknown>,
    });
    if (result instanceof Response) {
      if (!cfg.headers && cfg.status === undefined && !isHead) {
        return result;
      }
      const headers = new Headers(result.headers);
      for (const [name, value] of Object.entries(cfg.headers ?? {})) {
        headers.set(name, value);
      }
      return new Response(isHead ? null : result.body, {
        status: cfg.status ?? result.status,
        statusText: result.statusText,
        headers,
      });
    }
    if (typeof result === 'string') {
      const headers = homepageHeadersWithDefaults(cfg.headers, 'text/plain; charset=utf-8');
      return new Response(isHead ? null : result, { status: cfg.status ?? 200, headers });
    }
    const headers = homepageHeadersWithDefaults(cfg.headers, 'application/json; charset=utf-8');
    return new Response(isHead ? null : JSON.stringify(result), { status: cfg.status ?? 200, headers });
  }

  if (cfg.redirect !== undefined) {
    const rawTarget = String(cfg.redirect).trim();
    const hasCtrl = [...rawTarget].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f);
    if (!rawTarget || hasCtrl || rawTarget.startsWith('//') || rawTarget.startsWith('/\\') || rawTarget.includes('\\')) {
      return new Response(JSON.stringify({ code: 500, message: 'Invalid homepage redirect URL.' }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      });
    }
    const targetUrl = new URL(rawTarget, request.url);
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      return new Response(JSON.stringify({ code: 500, message: 'Invalid homepage redirect protocol.' }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      });
    }
    const headers = new Headers(cfg.headers);
    headers.set('location', targetUrl.toString());
    return new Response(null, { status: cfg.status ?? 302, headers });
  }

  if (cfg.html !== undefined) {
    const headers = homepageHeadersWithDefaults(cfg.headers, 'text/html; charset=utf-8');
    return new Response(isHead ? null : cfg.html, { status: cfg.status ?? 200, headers });
  }

  if (cfg.text !== undefined) {
    const headers = homepageHeadersWithDefaults(cfg.headers, 'text/plain; charset=utf-8');
    return new Response(isHead ? null : cfg.text, { status: cfg.status ?? 200, headers });
  }

  const headers = homepageHeadersWithDefaults(cfg.headers, 'application/json; charset=utf-8');
  return new Response(isHead ? null : JSON.stringify(cfg.json ?? {}), {
    status: cfg.status ?? 200,
    headers,
  });
}

function filterOpenApiDocumentForAdmin(spec: OpenApiSpec, adminEnabled: boolean): OpenApiSpec {
  if (adminEnabled) return spec;
  const filteredPaths = Object.fromEntries(
    Object.entries(spec.paths ?? {}).filter(([path]) => !path.startsWith('/admin/api/')),
  );
  const components = spec.components
    ? {
        ...spec.components,
        securitySchemes: spec.components.securitySchemes
          ? Object.fromEntries(
              Object.entries(spec.components.securitySchemes).filter(([key]) => key !== 'adminBearerAuth'),
            )
          : undefined,
      }
    : undefined;
  return {
    ...spec,
    paths: filteredPaths,
    ...(components ? { components } : {}),
  };
}

function getFrontendConfig(env: Env): FrontendConfigLike | undefined {
  return (parseConfig(env) as { frontend?: FrontendConfigLike } | undefined)?.frontend;
}

async function fetchFrontendAssetResponse(
  assets: NonNullable<Env['ASSETS']>,
  assetRequest: Request,
): Promise<Response> {
  let currentRequest = assetRequest;
  const visitedUrls = new Set<string>();

  for (let attempt = 0; attempt <= FRONTEND_ASSET_REDIRECT_LIMIT; attempt += 1) {
    visitedUrls.add(currentRequest.url);
    const assetResponse = await assets.fetch(currentRequest);
    if (!FRONTEND_ASSET_REDIRECT_STATUSES.has(assetResponse.status)) {
      return assetResponse;
    }

    const location = assetResponse.headers.get('location');
    if (!location) {
      return assetResponse;
    }

    const nextUrl = new URL(location, currentRequest.url);
    if (nextUrl.origin !== new URL(currentRequest.url).origin) {
      return assetResponse;
    }

    if (visitedUrls.has(nextUrl.toString())) {
      return assetResponse;
    }

    currentRequest = new Request(nextUrl.toString(), currentRequest);
  }

  return assets.fetch(currentRequest);
}

async function serveFrontendAsset(c: { env: Env; req: { raw: Request } }): Promise<Response | null> {
  const frontend = getFrontendConfig(c.env);
  if (!frontend) {
    return null;
  }

  const assetRequest = createFrontendAssetRequest(c.req.raw, frontend);
  if (!assetRequest) {
    return null;
  }

  const assets = c.env.ASSETS;
  if (!assets) {
    return new Response(
      JSON.stringify({ code: 404, message: assetUnavailableMessage('frontend bundle') }),
      {
        status: 404,
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      },
    );
  }

  const assetResponse = await fetchFrontendAssetResponse(assets, assetRequest);
  let headerPathname = new URL(assetRequest.url).pathname;
  if (assetResponse.url) {
    try {
      headerPathname = new URL(assetResponse.url).pathname;
    } catch {
      // Keep original pathname when response URL is empty or opaque.
    }
  }
  return applyFrontendAssetHeaders(
    assetResponse,
    headerPathname,
    frontend.headers,
  );
}

function createBaseApp(): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  app.use('*', errorHandlerMiddleware);
  app.use('*', loggerMiddleware);
  app.use('*', corsMiddleware);

  app.use('*', rateLimitMiddleware);
  app.use('/api/*', authMiddleware);
  app.use('/internal/*', internalGuardMiddleware);

  return app;
}

function finalizeApp(app: Hono<HonoEnv>): Hono<HonoEnv> {
  app.on(['GET', 'HEAD'], '*', async (c) => {
    const env = c.env as Env;
    const frontendResponse = await serveFrontendAsset({ env, req: c.req });
    if (frontendResponse) {
      return frontendResponse;
    }

    return notFoundResponse(c);
  });

  app.notFound((c) => notFoundResponse(c));

  app.onError((err, c) => handleRouteError(err, c));

  return app;
}

async function buildOpenApiSpecBuilder(): Promise<(origin: string) => OpenApiSpec> {
  const [{ OpenAPIHono }, { zodDefaultHook }, { normalizeOpenApiDocument }, routers] = await Promise.all([
    import('./lib/hono.js'),
    import('./lib/schemas.js'),
    import('./lib/openapi.js'),
    Promise.all(routeDomains.map(async ({ mount, load }) => [mount, await load()] as const)),
  ]);
  const app = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });
  for (const [mount, router] of routers) app.route(mount, router);

  return (origin: string) => {
    const spec = app.getOpenAPI31Document({
      openapi: '3.1.0',
      info: { title: 'FlareBase API', version: SERVER_VERSION },
    });
    return normalizeOpenApiDocument(spec as OpenApiSpec, origin);
  };
}

function getOpenApiSpecBuilder(): Promise<(origin: string) => OpenApiSpec> {
  if (!openApiSpecBuilderPromise) {
    openApiSpecBuilderPromise = buildOpenApiSpecBuilder().catch((err) => {
      openApiSpecBuilderPromise = null;
      throw err;
    });
  }
  return openApiSpecBuilderPromise;
}

function buildCoreApp(): Hono<HonoEnv> {
  const app = createBaseApp();

  app.on(['GET', 'HEAD'], '/', async (c) => {
    const env = c.env as Env;
    const config = parseConfig(env);
    if (config.homepage !== undefined) {
      return renderHomepageResponse(config.homepage, c.req.raw, env);
    }
    const frontendResponse = await serveFrontendAsset({ env, req: c.req });
    if (frontendResponse) {
      return frontendResponse;
    }
    return notFoundResponse(c);
  });

  app.get('/favicon.ico', async (c) => {
    const env = c.env as Env;
    const frontendResponse = await serveFrontendAsset({ env, req: c.req });
    if (frontendResponse) {
      return frontendResponse;
    }
    if (!isAdminEnabled(env, parseConfig(env))) {
      return notFoundResponse(c);
    }
    const externalFaviconUrl = resolveAdminFaviconTarget(env.ADMIN_ORIGIN);
    if (externalFaviconUrl) {
      return c.redirect(externalFaviconUrl, 302);
    }

    const assets = env.ASSETS;
    if (!assets) {
      return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
    }

    const url = new URL(c.req.url);
    url.pathname = '/admin/favicon.svg';
    return assets.fetch(createAdminAssetRequest(new Request(url.toString(), c.req.raw)));
  });

  app.get('/favicon.svg', async (c) => {
    const env = c.env as Env;
    const frontendResponse = await serveFrontendAsset({ env, req: c.req });
    if (frontendResponse) {
      return frontendResponse;
    }
    if (!isAdminEnabled(env, parseConfig(env))) {
      return notFoundResponse(c);
    }
    const externalFaviconUrl = resolveAdminFaviconTarget(env.ADMIN_ORIGIN);
    if (externalFaviconUrl) {
      return c.redirect(externalFaviconUrl, 302);
    }

    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(c.req.raw);
    }

    return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
  });

  app.get('/_app/*', async (c) => {
    const env = c.env as Env;
    if (!isAdminEnabled(env, parseConfig(env))) {
      const frontendResponse = await serveFrontendAsset({ env, req: c.req });
      if (frontendResponse) {
        return frontendResponse;
      }
      return notFoundResponse(c);
    }
    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(c.req.raw);
    }

    return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
  });

  const applyAdminFrameSecurityHeaders = (response: Response): Response => {
    const headers = new Headers(response.headers);
    if (!headers.has('Content-Security-Policy')) {
      headers.set('Content-Security-Policy', "frame-ancestors 'self'");
    } else {
      const existing = headers.get('Content-Security-Policy') ?? '';
      if (!/frame-ancestors/i.test(existing)) {
        headers.set('Content-Security-Policy', `${existing}; frame-ancestors 'self'`);
      }
    }
    if (!headers.has('X-Frame-Options')) {
      headers.set('X-Frame-Options', 'SAMEORIGIN');
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  app.get('/admin/*', async (c) => {
    const env = c.env as Env;
    if (!isAdminEnabled(env, parseConfig(env))) {
      return notFoundResponse(c);
    }
    const externalAdminUrl = resolveAdminRedirectTarget(c.req.url, env.ADMIN_ORIGIN);
    if (externalAdminUrl) {
      return c.redirect(externalAdminUrl, 302);
    }
    const assets = env.ASSETS;
    if (assets) {
      return applyAdminFrameSecurityHeaders(await assets.fetch(createAdminAssetRequest(c.req.raw)));
    }
    return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
  });

  app.get('/admin', async (c) => {
    const env = c.env as Env;
    if (!isAdminEnabled(env, parseConfig(env))) {
      return notFoundResponse(c);
    }
    const externalAdminUrl = resolveAdminRedirectTarget(c.req.url, env.ADMIN_ORIGIN);
    if (externalAdminUrl) {
      return c.redirect(externalAdminUrl, 302);
    }
    const assets = env.ASSETS;
    if (assets) {
      return applyAdminFrameSecurityHeaders(await assets.fetch(createAdminAssetRequest(c.req.raw)));
    }
    return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
  });

  app.get('/harness', (c) => {
    return c.redirect('/harness/', 302);
  });

  app.get('/harness/', async (c) => {
    const env = c.env as Env;
    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(c.req.raw);
    }
    return c.json({ code: 404, message: assetUnavailableMessage('harness assets') }, 404);
  });

  app.get('/harness/assets/*', async (c) => {
    const env = c.env as Env;
    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(c.req.raw);
    }
    return c.json({ code: 404, message: assetUnavailableMessage('harness assets') }, 404);
  });

  app.get('/harness/*', (c) => {
    return c.redirect('/harness/', 302);
  });

  app.get('/openapi.json', async (c) => {
    const env = c.env as Env;
    const buildSpec = await getOpenApiSpecBuilder();
    return c.json(filterOpenApiDocumentForAdmin(
      buildSpec(new URL(c.req.url).origin),
      isAdminEnabled(env, parseConfig(env)),
    ));
  });

  return finalizeApp(app);
}

const coreApp = buildCoreApp();

async function buildDomainApp(domain: RouteDomain): Promise<Hono<HonoEnv>> {
  const app = createBaseApp();
  // The relaxed OpenAPI wrapper omits Hono's private types, not its runtime base class.
  const router = await domain.load();
  app.route(domain.mount, router as unknown as Hono<HonoEnv>);
  return finalizeApp(app);
}

function getDomainApp(domain: RouteDomain): Promise<Hono<HonoEnv>> {
  let promise = domainAppPromises.get(domain);
  if (!promise) {
    promise = buildDomainApp(domain).catch((err) => {
      domainAppPromises.delete(domain);
      throw err;
    });
    domainAppPromises.set(domain, promise);
  }
  return promise;
}

const RUNTIME_SETTINGS_ROUTE_MOUNTS = new Set([
  '/api/auth',
  '/api/auth/admin',
  '/api/auth/oauth',
  '/api/functions',
  '/api/config',
  '/api/captcha',
  '/api/push',
  '/admin/api',
]);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    await ensureServerStartup();
    const domain = resolveRouteDomain(new URL(request.url).pathname);
    if (domain && RUNTIME_SETTINGS_ROUTE_MOUNTS.has(domain.mount)) {
      await hydrateRuntimeSettings(env);
    }
    const adminDisabled = domain?.mount === '/admin/api' && !isAdminEnabled(env, parseConfig(env));
    const app = domain && !adminDisabled ? await getDomainApp(domain) : coreApp;
    return app.fetch(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    await hydrateRuntimeSettings(env);
    const { executeManagedScheduledEvent } = await import('./lib/managed-scheduled-runtime.js');
    const report = await executeManagedScheduledEvent(event, env, ctx);

    if (!report.complete) {
      throw new Error(
        `Scheduled delivery '${event.cron}' did not complete: ${report.outcomes
          .filter(({ status }) => status !== 'succeeded' && status !== 'duplicate')
          .map(({ itemId, status }) => `${itemId}=${status}`)
          .join(', ')}.`,
      );
    }
  },
};
