import { afterEach, describe, expect, it } from 'vitest';
import { defineConfig } from '@flarebase/shared';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { setConfig } from '../lib/runtime-config.js';
import {
  isRoomId, MAX_ROOM_ID_BYTES, resolveRoomRuntime, ROOM_ACTOR_PREFIX, roomActorName,
} from '../lib/room-runtime.js';
import { roomRoute } from '../routes/room.js';
import type { Env } from '../types.js';

function createRoomRuntimeEnv(): Env {
  return {
    KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
      getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
    } as unknown as KVNamespace,
    ROOMS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        fetch: async () => new Response(JSON.stringify({ runtime: 'rooms' }), {
          headers: { 'Content-Type': 'application/json' },
          status: 201,
        }),
      }),
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;
}

function createRoomApp() {
  const app = new OpenAPIHono<HonoEnv>();
  app.route('/api/room', roomRoute);
  return app;
}

describe('room runtime selection', () => {
  afterEach(() => {
    setConfig({});
  });

  it('uses an exact, bounded ID for actor and socket identity', () => {
    expect(ROOM_ACTOR_PREFIX).toBe('room:');
    expect(isRoomId('商店/货架:一 🎮')).toBe(true);
    expect(roomActorName('商店/货架:一 🎮')).toBe('room:商店/货架:一 🎮');
    expect(roomActorName('room:one')).not.toBe(roomActorName('one'));
    expect(isRoomId('a'.repeat(MAX_ROOM_ID_BYTES))).toBe(true);
    expect(isRoomId('a'.repeat(MAX_ROOM_ID_BYTES + 1))).toBe(false);
    expect(isRoomId('店'.repeat(MAX_ROOM_ID_BYTES / 3))).toBe(true);
    expect(isRoomId('店'.repeat(MAX_ROOM_ID_BYTES / 3 + 1))).toBe(false);
    for (const id of ['', '  ', ' x', 'x ', 'x'+String.fromCharCode(0), String.fromCharCode(0xd800)]) expect(isRoomId(id)).toBe(false);
  });

  it('always resolves to the rooms runtime', () => {
    const env = createRoomRuntimeEnv();
    const resolved = resolveRoomRuntime(env);

    expect(resolved.target).toBe('rooms');
    expect(resolved.actor?.capabilities).toEqual({ webSocket: true, hibernation: true, alarm: true });
  });

  it('does not advertise an actor without the ROOMS binding', () => {
    const env = createRoomRuntimeEnv();
    delete (env as unknown as Record<string, unknown>).ROOMS;
    expect(resolveRoomRuntime(env)).toEqual({ target: 'rooms', actor: undefined });
  });
});

describe('room route runtime routing', () => {
  afterEach(() => {
    setConfig({});
  });

  it('routes metadata requests to the rooms runtime', async () => {
    setConfig(defineConfig({
      room: {
        runtime: {
          target: 'rooms',
        },
        public: {
          metadata: true,
        },
      },
    }));

    const app = createRoomApp();
    const response = await app.request('/api/room/metadata?id=room-1', {
      method: 'GET',
    }, createRoomRuntimeEnv());

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ runtime: 'rooms' });
  });

  it('routes summary requests to the rooms runtime', async () => {
    setConfig(defineConfig({
      room: {
        runtime: {
          target: 'rooms',
        },
        public: {
          metadata: true,
        },
      },
    }));

    const app = createRoomApp();
    const response = await app.request('/api/room/summary?id=room-1', {
      method: 'GET',
    }, createRoomRuntimeEnv());

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ runtime: 'rooms' });
  });

  it('routes websocket upgrades to the rooms runtime', async () => {
    setConfig(defineConfig({
      room: {
        runtime: {
          target: 'rooms',
        },
      },
    }));

    const app = createRoomApp();
    const response = await app.request('/api/room?id=room-1', {
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
      },
    }, createRoomRuntimeEnv());

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ runtime: 'rooms' });
  });

  it('returns an error when ROOMS binding is missing', async () => {
    setConfig(defineConfig({
      room: {
        runtime: {
          target: 'rooms',
        },
        public: {
          metadata: true,
        },
      },
    }));

    const env = createRoomRuntimeEnv();
    delete (env as unknown as Record<string, unknown>).ROOMS;

    const app = createRoomApp();
    const response = await app.request('/api/room/metadata?id=room-1', {
      method: 'GET',
    }, env);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      message: "Room runtime 'rooms' not configured",
    });
  });

  it('reports the rooms runtime in connect-check diagnostics', async () => {
    setConfig(defineConfig({
      room: {
        runtime: {
          target: 'rooms',
        },
      },
    }));

    const app = createRoomApp();
    const response = await app.request('/api/room/connect-check?id=room-1', {
      method: 'GET',
    }, createRoomRuntimeEnv());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      runtime: 'rooms',
    });
  });

});
