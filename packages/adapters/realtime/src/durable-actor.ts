import type { ActorCapabilities, ActorInstancePort, ActorPort, ActorStatePort } from '@flarebase/ports';

const durableActorCapabilities: ActorCapabilities = Object.freeze({
  webSocket: true, hibernation: true, alarm: true,
});

export interface DurableActorBinding<Id, Input, Output> {
  idFromName(name: string): Id;
  get(id: Id): { fetch(request: Input): Promise<Output> };
}

export function createDurableActorPort<Id, Input, Output>(
  binding: DurableActorBinding<Id, Input, Output>,
): ActorPort<Input, Output> {
  return {
    capabilities: durableActorCapabilities,
    // Forward the actual response; rebuilding it drops the native 101 upgrade.
    fetch: (name, request) => binding.get(binding.idFromName(name)).fetch(request),
  };
}

type DurableActorId = { toString(): string };
type DurableSocket = {
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
};

type ActorRecords = Pick<ActorStatePort, 'get' | 'put' | 'delete'>;
type NativeActorRecords = Omit<ActorRecords, 'delete'> & { delete(key: string): Promise<unknown> };

function adaptActorRecords(storage: NativeActorRecords): ActorRecords {
  return {
    get: key => storage.get(key),
    put: (key, value) => storage.put(key, value),
    async delete(key) { await storage.delete(key); },
  };
}

export function createDurableActorState(storage: NativeActorRecords & Pick<ActorStatePort, 'list'>): ActorStatePort {
  return {
    ...adaptActorRecords(storage),
    list: options => storage.list(options),
  };
}

export interface DurableActorState<Socket> {
  id: DurableActorId;
  storage: NativeActorRecords & {
    setAlarm(epochMs: number): Promise<void>;
  };
  acceptWebSocket(socket: Socket, tags: string[]): void;
  getWebSockets(): Socket[];
  getTags(socket: Socket): string[];
  waitUntil(promise: Promise<unknown>): void;
}

export function createDurableActorInstance<Socket extends DurableSocket, Upgrade>(
  state: DurableActorState<Socket>,
  binding: { idFromName(name: string): DurableActorId },
  createUpgrade: () => { socket: Socket; respond(): Upgrade },
): ActorInstancePort<Socket, Upgrade> {
  return {
    capabilities: durableActorCapabilities,
    owns: name => state.id.toString() === binding.idFromName(name).toString(),
    storage: {
      ...adaptActorRecords(state.storage),
      setAlarm: epochMs => state.storage.setAlarm(epochMs),
    },
    upgrade(tags) {
      const connection = createUpgrade();
      state.acceptWebSocket(connection.socket, tags);
      return { socket: connection.socket, response: connection.respond() };
    },
    sockets: () => state.getWebSockets(),
    tags: socket => state.getTags(socket),
    readAttachment: socket => socket.deserializeAttachment?.(),
    writeAttachment: (socket, value) => socket.serializeAttachment?.(value),
    waitUntil: promise => state.waitUntil(promise),
  };
}
