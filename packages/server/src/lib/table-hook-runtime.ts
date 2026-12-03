import type { FlareBaseConfig, HookCtx } from '@flarebase/shared';
import { resolveAuthDb } from './auth-db-adapter.js';
import { publishFlatLiveBroadcast } from './database-live-emitter.js';
import { getPushPort } from './request-ports.js';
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
          const provider = getPushPort(config.push, env);
          if (!provider) return;

          const db = resolveAuthDb(env as unknown as Record<string, unknown>);
          await db.ensureAuthSchema();
          const devices = await db.getDevicesForUser(userId);
          if (devices.length === 0) return;

          await Promise.allSettled(
            devices.map((device) =>
              provider.send({ token: device.token, platform: device.platform, payload }),
            ),
          );
        } catch (error) {
          console.warn('[FlareBase] table hook push.send failed:', error);
        }
      },
    },
  };
}
