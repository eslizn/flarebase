import { createSubscription, type Subscription } from './types.js';

interface LiveConnection {
  reconnect(): void;
  disconnect(): void;
}

/**
 * A Live socket has one server predicate per channel. Share matching listeners
 * on that socket; isolate conflicting predicates on a separate authenticated
 * socket rather than broadening either stream. No wire-version dependency.
 */
export class LiveFilterConnections<C extends LiveConnection> {
  private groups = new Map<string, Map<string, { connection: C; listeners: number }>>();

  subscribe(
    channel: string, filters: unknown, orFilters: unknown, primary: C,
    create: () => C, attach: (connection: C) => Subscription,
  ): Subscription {
    const key = JSON.stringify([filters ?? [], orFilters ?? []]);
    let groups = this.groups.get(channel);
    if (!groups) this.groups.set(channel, groups = new Map());
    let group = groups.get(key);
    if (!group) {
      const primaryTaken = Array.from(groups.values()).some(value => value.connection === primary);
      groups.set(key, group = { connection: primaryTaken ? create() : primary, listeners: 0 });
    }
    group.listeners++;
    const release = () => {
      if (--group.listeners) return;
      groups.delete(key);
      if (!groups.size && this.groups.get(channel) === groups) this.groups.delete(channel);
      if (group.connection !== primary) group.connection.disconnect();
    };
    let sub: Subscription;
    try {
      sub = attach(group.connection);
    } catch (error) {
      release();
      throw error;
    }
    let active = true;
    return createSubscription(() => {
      if (!active) return;
      active = false;
      sub.unsubscribe();
      release();
    });
  }

  siblings(primary: C): C[] {
    return [...this.groups.values()].flatMap(groups =>
      [...groups.values()].map(group => group.connection).filter(connection => connection !== primary),
    );
  }

  clear(): void { this.groups.clear(); }
}
