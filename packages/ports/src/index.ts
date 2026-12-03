export * from './storage.js';
export * from './edge-services.js';
export * from './vector.js';
export type * from './email.js';
export type * from './push.js';
export type * from './runtime.js';
export * from './scheduler.js';
export type * from './oauth-state.js';
export type * from './auth-persistence.js';
export type * from './auth.js';
export * from './database.js';

/** Non-durable publish/subscribe transport. Consumers may deduplicate a retried delivery ID. */
export interface PubSubPort {
  publish(publication: { topic: string; deliveryId: string; message: unknown }): Promise<void>;
}

/** Text KV with provider-owned cursors and optional expiry in seconds. */
export interface KvPort {
  get(key: string): Promise<string | null>;
  getJson(key: string): Promise<unknown>;
  put(key: string, value: string, options?: { ttlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }>;
}

export interface ActorCapabilities {
  readonly webSocket: boolean;
  readonly hibernation: boolean;
  readonly alarm: boolean;
}

/** Routes a request to the single actor that owns a logical name. */
export interface ActorPort<Input, Output> {
  readonly capabilities: ActorCapabilities;
  fetch(name: string, request: Input): Promise<Output>;
}

/** Actor-owned state, including prefix scans for expiry and coordination. */
export interface ActorStatePort {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

/** Durable state and connection lifecycle of the currently executing actor. */
export interface ActorInstancePort<Socket, Upgrade> {
  readonly capabilities: ActorCapabilities;
  owns(name: string): boolean;
  readonly storage: Pick<ActorStatePort, 'get' | 'put' | 'delete'> & {
    setAlarm(epochMs: number): Promise<void>;
  };
  upgrade(tags: string[]): { socket: Socket; response: Upgrade };
  sockets(): Socket[];
  tags(socket: Socket): string[];
  readAttachment(socket: Socket): unknown;
  writeAttachment(socket: Socket, value: unknown): void;
  waitUntil(promise: Promise<unknown>): void;
}
export * from './analytics.js';
export type * from './deploy.js';
