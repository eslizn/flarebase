import { createD1DatabasePort, type D1RecordBinding } from '@flarebase/adapter-sql';
import { createDurablePubSub, type DurableHubBinding } from '@flarebase/adapter-realtime';
import type { DatabaseCatalog, DatabasePort, PubSubPort } from '@flarebase/ports';

/** Assemble the primary storage port from the deployment's DB binding. */
export function cloudflare(bindings: { DB: D1RecordBinding }, tables: DatabaseCatalog): {
  database: DatabasePort;
} {
  return { database: createD1DatabasePort(bindings.DB, tables) };
}

export { createDurableSqlDatabasePort } from '@flarebase/adapter-sql';

export function cloudflareRealtime<Id>(binding: DurableHubBinding<Id>, hub: string, path: string): PubSubPort {
  return createDurablePubSub(binding, hub, path);
}

export {
  createDurableActorInstance as cloudflareActorInstance,
  createDurableActorState as cloudflareActorState,
  createDurableActorPort as cloudflareActor,
} from '@flarebase/adapter-realtime';
export { cloudflareKv, cloudflareNamedKv } from './kv.js';
export { createR2Storage as cloudflareStorage } from '@flarebase/adapter-storage';
export { cloudflareAssets } from './assets.js';
export { cloudflareCaptcha } from './captcha.js';
export { cloudflareRateLimit } from './rate-limit.js';
export { cloudflareVector } from './vector.js';
export { cloudflareAnalytics } from './analytics.js';
export { cloudflareRuntime, SELF_HOST_GATEWAY_AUTHORITY_HEADER } from './runtime.js';
export { cloudflareScheduler, cloudflareScheduleStore, cloudflareScheduleAlarm } from './scheduler.js';
export { cloudflareOAuthState } from './oauth-state.js';
export { cloudflareAuth } from './auth-storage.js';
export { createEmailProvider as cloudflareEmail } from '@flarebase/adapter-email';
export { createPushProvider as cloudflarePush } from '@flarebase/adapter-push';
export { CloudflareLogsQueue } from './analytics-log-queue.js';
export { buildBreakdownSQL, buildOverviewSQL, buildTimeSeriesSQL, buildTopEndpointsSQL } from './analytics-sql.js';
