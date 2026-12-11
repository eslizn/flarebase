import type { FlareBaseConfig, HookCtx } from '@flarebase/shared';
import { resolveAuthDb } from './auth-db.js';
import { publishFlatLiveBroadcast } from './database-live-emitter.js';
import { getPushSender } from './worker-bindings.js';
import type { Env } from '../types.js';

export function buildTableHookRuntimeServices(
  config: FlareBaseConfig,
  env: Env,
): Pick<HookCtx, 'databaseLive' | 'push'> {
  return {
    databaseLive: {
      async broadcast(channel: string, event: string, data: unknown): Promise<void> {
        await publishFlatLiveBroadcast(env, channel, event, data);
      },
    },
    push: {
      async send(userId: string, payload: { title?: string; body: string }): Promise<void> {
        try {
          const provider = getPushSender(config.push, env);
          if (!provider) return;

          const db = resolveAuthDb(env as unknown as Record<string, unknown>);
          await db.ensureAuthSchema();
          const devices = await db.getDevicesForUser(userId);
          if (devices.length === 0) return;

          const results = await Promise.allSettled(
            devices.map((device) =>
              provider.send({ token: device.token, platform: device.platform, payload }),
            ),
          );
          const failed = results.filter(result => result.status === 'rejected' || !result.value.success).length;
          if (failed) console.warn('[FlareBase] Table hook push delivery incomplete', { failed, total: results.length });
        } catch (error) {
          console.warn('[FlareBase] table hook push.send failed:', error);
        }
      },
    },
  };
}
