import { expect, it, vi } from 'vitest';
import { createDurableActorInstance, createDurableActorPort } from '../src/index.js';

it('routes by logical name and preserves the untouched upgrade response', async () => {
  const request = new Request('https://room.internal/websocket', { headers: { Upgrade: 'websocket' } });
  const upgrade = { status: 101, webSocket: Symbol('native client connection') };
  const fetch = vi.fn().mockResolvedValueOnce(upgrade).mockRejectedValueOnce(new Error('actor unavailable'));
  const get = vi.fn(() => ({ fetch }));
  const idFromName = vi.fn((name: string) => 'native:' + name);
  const actor = createDurableActorPort({ idFromName, get });

  expect(actor.capabilities).toEqual({ webSocket: true, alarm: true, hibernation: true });
  await expect(actor.fetch('room:one', request)).resolves.toBe(upgrade);
  expect(idFromName).toHaveBeenCalledWith('room:one');
  expect(get).toHaveBeenCalledWith('native:room:one');
  expect(fetch).toHaveBeenCalledWith(request);
  await expect(actor.fetch('room:two', request)).rejects.toThrow('actor unavailable');
  expect(get).toHaveBeenCalledWith('native:room:two');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps state, alarm, hibernation metadata, and connection acceptance on the owning actor', async () => {
  const records = new Map<string, unknown>();
  const storage = {
    get: async <T>(key: string) => records.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => { records.set(key, value); },
    delete: async (key: string) => records.delete(key),
    setAlarm: vi.fn(async (_epochMs: number) => {}),
  };
  let attachment: unknown;
  const socket = {
    serializeAttachment(value: unknown) { attachment = value; },
    deserializeAttachment() { return attachment; },
  };
  const response = { status: 101 };
  const registered = new Map<typeof socket, string[]>();
  const waitUntil = vi.fn();
  const instance = createDurableActorInstance({
    id: 'native:room:one',
    storage,
    acceptWebSocket: (accepted, tags) => { registered.set(accepted, tags); },
    getWebSockets: () => [...registered.keys()],
    getTags: accepted => registered.get(accepted) ?? [],
    waitUntil,
  }, { idFromName: name => 'native:' + name }, () => ({ socket, respond() {
    expect(registered.has(socket)).toBe(true);
    return response;
  } }));

  expect(instance.owns('room:one')).toBe(true);
  expect(instance.owns('room:other')).toBe(false);
  expect(instance.capabilities).toMatchObject({ hibernation: true, alarm: true });
  await instance.storage.put('score', { points: 3 });
  await expect(instance.storage.get('score')).resolves.toEqual({ points: 3 });
  await instance.storage.delete('score');
  await expect(instance.storage.get('score')).resolves.toBeUndefined();
  await instance.storage.setAlarm(12345);
  expect(storage.setAlarm).toHaveBeenCalledWith(12345);

  const accepted = instance.upgrade(['room-id:one']);
  expect(accepted.response).toBe(response);
  expect(instance.sockets()).toEqual([socket]);
  expect(instance.tags(accepted.socket)).toEqual(['room-id:one']);
  instance.writeAttachment(accepted.socket, { authenticated: true });
  expect(instance.readAttachment(accepted.socket)).toEqual({ authenticated: true });
  const background = Promise.resolve();
  instance.waitUntil(background);
  expect(waitUntil).toHaveBeenCalledWith(background);
});
