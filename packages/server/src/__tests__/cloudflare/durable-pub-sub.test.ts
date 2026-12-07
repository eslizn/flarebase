import { expect, it, vi } from 'vitest';
import { createDurablePubSub } from '../../lib/cloudflare/durable-pub-sub.js';

it('retries the same publication ID through the configured hub', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValue({ ok: true, status: 200 });
  const get = vi.fn(() => ({ fetch }));
  const pubSub = createDurablePubSub({ get, idFromName: name => `id:${name}` }, 'live', '/publish');
  const message = { topic: 'dblive:notes', deliveryId: 'same-id', message: { event: 'changed' } };
  await pubSub.publish(message);
  expect(get).toHaveBeenCalledWith('id:live');
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [url, request] of fetch.mock.calls) {
    expect(url).toBe('http://internal/publish');
    expect(JSON.parse(request.body)).toEqual(message);
  }
});

it('reports failure if the hub refuses both deliveries', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 });
  const pubSub = createDurablePubSub({ get: () => ({ fetch }), idFromName: name => name }, 'live', '/publish');
  await expect(pubSub.publish({ topic: 'example', deliveryId: 'id', message: {} })).rejects.toThrow('Pub/sub publication failed.');
  expect(fetch).toHaveBeenCalledTimes(2);
});
