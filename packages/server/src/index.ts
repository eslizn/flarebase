import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { FlareBaseError } from '@flarebase/shared';
import type { HonoEnv } from './lib/hono.js';
import type { OpenApiSpec } from './lib/openapi.js';
import type { Env } from './types.js';
import type { FrontendConfigLike } from './lib/frontend-config.js';
import { ensureServerStartup } from './lib/runtime-startup.js';
import { parseConfig } from './lib/runtime-config.js';
import { SERVER_VERSION } from './lib/version.js';
import { corsMiddleware } from './middleware/cors.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import { errorHandlerMiddleware } from './middleware/error-handler.js';
import { internalGuardMiddleware } from './middleware/internal-guard.js';
import { authMiddleware } from './middleware/auth.js';
import { loggerMiddleware } from './middleware/logger.js';
import { createAdminAssetRequest } from './lib/admin-assets.js';
import { resolveAdminFaviconTarget, resolveAdminRedirectTarget } from './lib/admin-routing.js';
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

type RouteDomain =
  | 'health'
  | 'auth'
  | 'auth-admin'
  | 'auth-oauth'
  | 'db-tables'
  | 'db-live'
  | 'schema'
  | 'storage'
  | 'functions'
  | 'kv'
  | 'vectorize'
  | 'config'
  | 'captcha'
  | 'push'
  | 'room'
  | 'analytics'
  | 'admin';

const routeLoaders = {
  health: () => import('./routes/health.js'),
  tables: () => import('./routes/tables.js'),
  schema: () => import('./routes/schema-endpoint.js'),
  auth: () => import('./routes/auth.js'),
  adminAuth: () => import('./routes/admin-auth.js'),
  oauth: () => import('./routes/oauth.js'),
  databaseLive: () => import('./routes/database-live.js'),
  storage: () => import('./routes/storage.js'),
  functions: () => import('./routes/functions.js'),
  admin: () => import('./routes/admin.js'),
  kv: () => import('./routes/kv.js'),
  vectorize: () => import('./routes/vectorize.js'),
  config: () => import('./routes/config.js'),
  captcha: () => import('./routes/captcha.js'),
  push: () => import('./routes/push.js'),
  room: () => import('./routes/room.js'),
  analytics: () => import('./routes/analytics-api.js'),
} as const;

const domainAppPromises = new Map<RouteDomain, Promise<Hono<HonoEnv>>>();
let openApiSpecBuilderPromise: Promise<(origin: string) => OpenApiSpec> | null = null;

function assetUnavailableMessage(
  assetName: 'admin dashboard' | 'frontend bundle' | 'harness assets',
): string {
  const label = `${assetName[0].toUpperCase()}${assetName.slice(1)}`;
  const verb = assetName === 'harness assets' ? 'are' : 'is';
  return `${label} ${verb} not deployed for this worker. Deploy the assets bundle or configure ADMIN_ORIGIN if they are hosted elsewhere.`;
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
  return applyFrontendAssetHeaders(
    assetResponse,
    new URL(assetRequest.url).pathname,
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

    return c.json({
      code: 404,
      message: `Path '${new URL(c.req.url).pathname}' was not found on this FlareBase server.`,
    }, 404);
  });

  app.notFound((c) => {
    return c.json({
      code: 404,
      message: `Path '${new URL(c.req.url).pathname}' was not found on this FlareBase server.`,
    }, 404);
  });

  app.onError((err, c) => {
    if (err instanceof SyntaxError) {
      return c.json(
        {
          code: 400,
          message: 'Invalid JSON payload. Please ensure your request body is valid JSON.',
        },
        400,
      );
    }
    if (err instanceof FlareBaseError) {
      return c.json(err.toJSON(), err.code as 400);
    }
    if (err instanceof HTTPException) {
      return c.json({ code: err.status, message: err.message }, err.status as 400);
    }
    const e = err as unknown as Record<string, unknown>;
    if (
      typeof e.code === 'number' &&
      e.code >= 400 &&
      e.code < 600 &&
      typeof e.message === 'string'
    ) {
      const body: { code: number; message: string; data?: unknown } = {
        code: e.code as number,
        message: e.message as string,
      };
      if (e.data) body.data = e.data;
      return c.json(body, e.code as number as 400);
    }
    console.error('Unhandled error:', err);
    return c.json({
      code: 500,
      message: `Internal server error while handling '${new URL(c.req.url).pathname}'. Check the worker logs for the original exception.`,
    }, 500);
  });

  return app;
}

async function buildOpenApiSpecBuilder(): Promise<(origin: string) => OpenApiSpec> {
  const [
    honoModule,
    schemasModule,
    openApiModule,
    healthRouteModule,
    tablesRouteModule,
    schemaRouteModule,
    authRouteModule,
    adminAuthRouteModule,
    oauthRouteModule,
    databaseLiveRouteModule,
    storageRouteModule,
    functionsRouteModule,
    adminRouteModule,
    kvRouteModule,
    vectorizeRouteModule,
    configRouteModule,
    captchaChallengeRouteModule,
    pushRouteModule,
    roomRouteModule,
    analyticsRouteModule,
  ] = await Promise.all([
    import('./lib/hono.js'),
    import('./lib/schemas.js'),
    import('./lib/openapi.js'),
    routeLoaders.health(),
    routeLoaders.tables(),
    routeLoaders.schema(),
    routeLoaders.auth(),
    routeLoaders.adminAuth(),
    routeLoaders.oauth(),
    routeLoaders.databaseLive(),
    routeLoaders.storage(),
    routeLoaders.functions(),
    routeLoaders.admin(),
    routeLoaders.kv(),
    routeLoaders.vectorize(),
    routeLoaders.config(),
    routeLoaders.captcha(),
    routeLoaders.push(),
    routeLoaders.room(),
    routeLoaders.analytics(),
  ]);

  const { OpenAPIHono } = honoModule;
  const { zodDefaultHook } = schemasModule;
  const { normalizeOpenApiDocument } = openApiModule;
  const app = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

  app.route('/api', healthRouteModule.healthRoute);
  app.route('/api/auth', authRouteModule.authRoute);
  app.route('/api/auth/admin', adminAuthRouteModule.adminAuthRoute);
  app.route('/api/auth/oauth', oauthRouteModule.oauthRoute);
  app.route('/api/db', tablesRouteModule.tablesRoute);
  app.route('/api/db', databaseLiveRouteModule.databaseLiveRoute);
  app.route('/api/schema', schemaRouteModule.schemaRoute);
  app.route('/api/storage', storageRouteModule.storageRoute);
  app.route('/api/functions', functionsRouteModule.functionsRoute);
  app.route('/api/kv', kvRouteModule.kvRoute);
  app.route('/api/vectorize', vectorizeRouteModule.vectorizeRoute);
  app.route('/api/config', configRouteModule.configRoute);
  app.route('/api/captcha', captchaChallengeRouteModule.captchaChallengeRoute);
  app.route('/api/push', pushRouteModule.pushRoute);
  app.route('/api/room', roomRouteModule.roomRoute);
  app.route('/api/analytics', analyticsRouteModule.analyticsApi);
  app.route('/admin/api', adminRouteModule.adminRoute);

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

  app.get('/', async (c) => {
    const env = c.env as Env;
    const frontendResponse = await serveFrontendAsset({ env, req: c.req });
    if (frontendResponse) {
      return frontendResponse;
    }
    return c.json({
      name: 'FlareBase API',
      docs: '/openapi.json',
      admin: env.ASSETS || env.ADMIN_ORIGIN?.trim() ? '/admin' : null,
    });
  });

  app.get('/favicon.ico', async (c) => {
    const env = c.env as Env;
    const frontendResponse = await serveFrontendAsset({ env, req: c.req });
    if (frontendResponse) {
      return frontendResponse;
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
    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(c.req.raw);
    }

    return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
  });

  app.get('/admin/*', async (c) => {
    const env = c.env as Env;
    const externalAdminUrl = resolveAdminRedirectTarget(c.req.url, env.ADMIN_ORIGIN);
    if (externalAdminUrl) {
      return c.redirect(externalAdminUrl, 302);
    }
    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(createAdminAssetRequest(c.req.raw));
    }
    return c.json({ code: 404, message: assetUnavailableMessage('admin dashboard') }, 404);
  });

  app.get('/admin', async (c) => {
    const env = c.env as Env;
    const externalAdminUrl = resolveAdminRedirectTarget(c.req.url, env.ADMIN_ORIGIN);
    if (externalAdminUrl) {
      return c.redirect(externalAdminUrl, 302);
    }
    const assets = env.ASSETS;
    if (assets) {
      return assets.fetch(createAdminAssetRequest(c.req.raw));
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
    const buildSpec = await getOpenApiSpecBuilder();
    return c.json(buildSpec(new URL(c.req.url).origin));
  });

  return finalizeApp(app);
}

const coreApp = buildCoreApp();

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function resolveRouteDomain(pathname: string): RouteDomain | null {
  if (pathname === '/api/health') return 'health';
  if (matchesPrefix(pathname, '/api/functions')) return 'functions';
  if (matchesPrefix(pathname, '/api/db/tables')) return 'db-tables';
  if (matchesPrefix(pathname, '/api/db')) return 'db-live';
  if (matchesPrefix(pathname, '/api/auth/admin')) return 'auth-admin';
  if (matchesPrefix(pathname, '/api/auth/oauth')) return 'auth-oauth';
  if (matchesPrefix(pathname, '/api/auth')) return 'auth';
  if (matchesPrefix(pathname, '/api/storage')) return 'storage';
  if (matchesPrefix(pathname, '/api/room')) return 'room';
  if (matchesPrefix(pathname, '/api/kv')) return 'kv';
  if (matchesPrefix(pathname, '/api/vectorize')) return 'vectorize';
  if (matchesPrefix(pathname, '/api/push')) return 'push';
  if (matchesPrefix(pathname, '/api/analytics')) return 'analytics';
  if (matchesPrefix(pathname, '/api/schema')) return 'schema';
  if (matchesPrefix(pathname, '/api/config')) return 'config';
  if (matchesPrefix(pathname, '/api/captcha')) return 'captcha';
  if (matchesPrefix(pathname, '/admin/api')) return 'admin';
  return null;
}

async function buildDomainApp(domain: RouteDomain): Promise<Hono<HonoEnv>> {
  const domainApp = createBaseApp();
  const mount = (prefix: string, subApp: unknown) => {
    domainApp.route(prefix, subApp as Hono<HonoEnv>);
  };

  switch (domain) {
    case 'health':
      mount('/api', (await routeLoaders.health()).healthRoute);
      break;
    case 'functions':
      mount('/api/functions', (await routeLoaders.functions()).functionsRoute);
      break;
    case 'db-tables':
      mount('/api/db', (await routeLoaders.tables()).tablesRoute);
      break;
    case 'db-live':
      mount('/api/db', (await routeLoaders.databaseLive()).databaseLiveRoute);
      break;
    case 'auth-admin':
      mount('/api/auth/admin', (await routeLoaders.adminAuth()).adminAuthRoute);
      break;
    case 'auth-oauth':
      mount('/api/auth/oauth', (await routeLoaders.oauth()).oauthRoute);
      break;
    case 'auth':
      mount('/api/auth', (await routeLoaders.auth()).authRoute);
      break;
    case 'storage':
      mount('/api/storage', (await routeLoaders.storage()).storageRoute);
      break;
    case 'room':
      mount('/api/room', (await routeLoaders.room()).roomRoute);
      break;
    case 'kv':
      mount('/api/kv', (await routeLoaders.kv()).kvRoute);
      break;
    case 'vectorize':
      mount('/api/vectorize', (await routeLoaders.vectorize()).vectorizeRoute);
      break;
    case 'push':
      mount('/api/push', (await routeLoaders.push()).pushRoute);
      break;
    case 'analytics':
      mount('/api/analytics', (await routeLoaders.analytics()).analyticsApi);
      break;
    case 'schema':
      mount('/api/schema', (await routeLoaders.schema()).schemaRoute);
      break;
    case 'config':
      mount('/api/config', (await routeLoaders.config()).configRoute);
      break;
    case 'captcha':
      mount('/api/captcha', (await routeLoaders.captcha()).captchaChallengeRoute);
      break;
    case 'admin':
      mount('/admin/api', (await routeLoaders.admin()).adminRoute);
      break;
  }

  return finalizeApp(domainApp);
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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    await ensureServerStartup();
    const domain = resolveRouteDomain(new URL(request.url).pathname);
    const app = domain ? await getDomainApp(domain) : coreApp;
    return app.fetch(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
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
