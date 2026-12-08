import type { HonoEnv, RelaxedInstance } from './hono.js';

export interface RouteDomain {
  readonly mount: string;
  /** Dispatch path when several domains share a Hono mount. Defaults to mount. */
  readonly dispatch?: string;
  readonly exact?: true;
  load(): Promise<RelaxedInstance<HonoEnv>>;
}

/** One entry per lazy sub-app, in OpenAPI registration order. */
export const routeDomains: readonly RouteDomain[] = [
  { mount: '/api', dispatch: '/api/health', exact: true, load: async () => (await import('../routes/health.js')).healthRoute },
  { mount: '/api/auth', load: async () => (await import('../routes/auth.js')).authRoute },
  { mount: '/api/auth/admin', load: async () => (await import('../routes/admin-auth.js')).adminAuthRoute },
  { mount: '/api/auth/oauth', load: async () => (await import('../routes/oauth.js')).oauthRoute },
  { mount: '/api/db', dispatch: '/api/db/tables', load: async () => (await import('../routes/tables.js')).tablesRoute },
  { mount: '/api/db', load: async () => (await import('../routes/database-live.js')).databaseLiveRoute },
  { mount: '/api/schema', load: async () => (await import('../routes/schema-endpoint.js')).schemaRoute },
  { mount: '/api/storage', load: async () => (await import('../routes/storage.js')).storageRoute },
  { mount: '/api/functions', load: async () => (await import('../routes/functions.js')).functionsRoute },
  { mount: '/api/kv', load: async () => (await import('../routes/kv.js')).kvRoute },
  { mount: '/api/vectorize', load: async () => (await import('../routes/vectorize.js')).vectorizeRoute },
  { mount: '/api/config', load: async () => (await import('../routes/config.js')).configRoute },
  { mount: '/api/captcha', load: async () => (await import('../routes/captcha.js')).captchaChallengeRoute },
  { mount: '/api/push', load: async () => (await import('../routes/push.js')).pushRoute },
  { mount: '/api/room', load: async () => (await import('../routes/room.js')).roomRoute },
  { mount: '/api/analytics', load: async () => (await import('../routes/analytics-api.js')).analyticsApi },
  { mount: '/admin/api', load: async () => (await import('../routes/admin.js')).adminRoute },
];

const domainsByPath = new Map(routeDomains.map((domain) => [domain.dispatch ?? domain.mount, domain]));

/** Select the longest matching path on a segment boundary, without loading it. */
export function resolveRouteDomain(pathname: string): RouteDomain | undefined {
  for (let end = pathname.length; end > 0; end = pathname.lastIndexOf('/', end - 1)) {
    const domain = domainsByPath.get(pathname.slice(0, end));
    if (domain && (!domain.exact || end === pathname.length)) return domain;
  }
  return undefined;
}
