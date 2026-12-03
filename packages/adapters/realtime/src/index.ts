import type { PubSubPort } from '@flarebase/ports';

export interface DurableHubBinding<Id> {
  idFromName(name: string): Id;
  get(id: Id): {
    fetch(url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<{
      ok: boolean;
      status: number;
    }>;
  };
}

export function createDurablePubSub<Id>(binding: DurableHubBinding<Id>, hub: string, path: string): PubSubPort {
  return {
    async publish(publication) {
      const body = JSON.stringify(publication);
      let failure: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const stub = binding.get(binding.idFromName(hub));
          const response = await stub.fetch(`http://internal${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          });
          if (!response.ok) throw new Error(`Pub/sub hub rejected a publication (HTTP ${response.status}).`);
          return;
        } catch (error) {
          failure = error;
        }
      }
      throw new Error('Pub/sub publication failed.', { cause: failure });
    },
  };
}

export {
  createDurableActorInstance,
  createDurableActorState,
  createDurableActorPort,
  type DurableActorBinding,
  type DurableActorState,
} from './durable-actor.js';
