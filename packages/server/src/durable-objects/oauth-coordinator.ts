
interface CoordinatorStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(epochMs: number): Promise<void>;
}

interface OAuthCoordinatorRecord {
  value: string | null;
  expiresAt: number;
  claimId?: string;
  leaseUntil?: number;
  completedValue?: string;
}

export class OAuthCoordinator {
  constructor(
    private readonly storage: CoordinatorStorage,
    private readonly clock: { now(): number },
  ) {}
  /** Auth data is D1-backed; this DO remains the strong one-shot OAuth coordinator. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/internal/oauth-state' && request.method === 'POST') {
      const body = await request.json() as { key?: unknown; value?: unknown; expiresAt?: unknown };
      if (
        typeof body.key !== 'string'
        || typeof body.value !== 'string'
        || typeof body.expiresAt !== 'number'
      ) return Response.json({ code: 400, message: 'Invalid OAuth state record.' }, { status: 400 });
      await this.storage.put(`oauth:${body.key}`, {
        value: body.value,
        expiresAt: body.expiresAt,
      });
      const currentAlarm = await this.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > body.expiresAt) {
        await this.storage.setAlarm(body.expiresAt);
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === '/internal/oauth-state' && request.method === 'DELETE') {
      const body = await request.json() as { key?: unknown };
      if (typeof body.key !== 'string') {
        return Response.json({ code: 400, message: 'Invalid OAuth state key.' }, { status: 400 });
      }
      const storageKey = `oauth:${body.key}`;
      const record = await this.storage.get<OAuthCoordinatorRecord>(storageKey);
      if (!record || record.value === null) return Response.json({ value: null });
      await this.storage.put(storageKey, { value: null, expiresAt: record.expiresAt });
      if (record.expiresAt < this.clock.now()) return Response.json({ value: null });
      return Response.json({ value: record.value });
    }

    if (url.pathname === '/internal/oauth-completion/claim' && request.method === 'POST') {
      const body = await request.json() as { key?: unknown; claimId?: unknown; leaseMs?: unknown };
      if (
        typeof body.key !== 'string'
        || typeof body.claimId !== 'string'
        || typeof body.leaseMs !== 'number'
        || body.leaseMs < 1_000
        || body.leaseMs > 60_000
      ) {
        return Response.json({ code: 400, message: 'Invalid OAuth completion claim.' }, { status: 400 });
      }
      const storageKey = `oauth:${body.key}`;
      const record = await this.storage.get<OAuthCoordinatorRecord>(storageKey);
      if (!record || record.expiresAt <= this.clock.now() || (record.value === null && !record.completedValue)) {
        if (record?.expiresAt && record.expiresAt <= this.clock.now()) await this.storage.delete(storageKey);
        return Response.json({ status: 'missing' });
      }
      if (record.completedValue) {
        return Response.json({ status: 'completed', value: record.completedValue });
      }
      if (record.claimId && record.claimId !== body.claimId && (record.leaseUntil ?? 0) > this.clock.now()) {
        return Response.json({ status: 'in-progress' });
      }
      const leaseUntil = this.clock.now() + body.leaseMs;
      const expiresAt = Math.max(record.expiresAt, leaseUntil + 5_000);
      await this.storage.put(storageKey, {
        ...record,
        claimId: body.claimId,
        leaseUntil,
        expiresAt,
      });
      const currentAlarm = await this.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > expiresAt) await this.storage.setAlarm(expiresAt);
      return Response.json({ status: 'claimed', value: record.value });
    }

    if (url.pathname === '/internal/oauth-completion/renew' && request.method === 'POST') {
      const body = await request.json() as { key?: unknown; claimId?: unknown; leaseMs?: unknown };
      if (
        typeof body.key !== 'string'
        || typeof body.claimId !== 'string'
        || typeof body.leaseMs !== 'number'
        || body.leaseMs < 1_000
        || body.leaseMs > 60_000
      ) {
        return Response.json({ code: 400, message: 'Invalid OAuth completion renewal.' }, { status: 400 });
      }
      const storageKey = `oauth:${body.key}`;
      const record = await this.storage.get<OAuthCoordinatorRecord>(storageKey);
      if (!record || record.claimId !== body.claimId || record.completedValue) {
        return Response.json({ renewed: false });
      }
      const leaseUntil = this.clock.now() + body.leaseMs;
      const expiresAt = Math.max(record.expiresAt, leaseUntil + 5_000);
      await this.storage.put(storageKey, { ...record, leaseUntil, expiresAt });
      const currentAlarm = await this.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > expiresAt) await this.storage.setAlarm(expiresAt);
      return Response.json({ renewed: true });
    }

    if (url.pathname === '/internal/oauth-completion/checkpoint' && request.method === 'POST') {
      const body = await request.json() as { key?: unknown; claimId?: unknown; value?: unknown };
      if (
        typeof body.key !== 'string'
        || typeof body.claimId !== 'string'
        || typeof body.value !== 'string'
      ) {
        return Response.json({ code: 400, message: 'Invalid OAuth completion checkpoint.' }, { status: 400 });
      }
      const storageKey = `oauth:${body.key}`;
      const record = await this.storage.get<OAuthCoordinatorRecord>(storageKey);
      if (!record || record.claimId !== body.claimId || record.completedValue) {
        return Response.json({ stored: false }, { status: 409 });
      }
      await this.storage.put(storageKey, { ...record, value: body.value });
      return Response.json({ stored: true });
    }

    if (url.pathname === '/internal/oauth-completion/complete' && request.method === 'POST') {
      const body = await request.json() as {
        key?: unknown;
        claimId?: unknown;
        value?: unknown;
        expiresAt?: unknown;
      };
      if (
        typeof body.key !== 'string'
        || typeof body.claimId !== 'string'
        || typeof body.value !== 'string'
        || typeof body.expiresAt !== 'number'
      ) {
        return Response.json({ code: 400, message: 'Invalid OAuth completion result.' }, { status: 400 });
      }
      const storageKey = `oauth:${body.key}`;
      const record = await this.storage.get<OAuthCoordinatorRecord>(storageKey);
      if (!record || record.claimId !== body.claimId || record.completedValue) {
        return Response.json({ stored: false }, { status: 409 });
      }
      await this.storage.put(storageKey, {
        value: null,
        completedValue: body.value,
        expiresAt: body.expiresAt,
      } satisfies OAuthCoordinatorRecord);
      const currentAlarm = await this.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > body.expiresAt) {
        await this.storage.setAlarm(body.expiresAt);
      }
      return Response.json({ stored: true });
    }

    if (url.pathname === '/internal/oauth-completion/release' && request.method === 'POST') {
      const body = await request.json() as { key?: unknown; claimId?: unknown };
      if (typeof body.key !== 'string' || typeof body.claimId !== 'string') {
        return Response.json({ code: 400, message: 'Invalid OAuth completion release.' }, { status: 400 });
      }
      const storageKey = `oauth:${body.key}`;
      const record = await this.storage.get<OAuthCoordinatorRecord>(storageKey);
      if (record && record.claimId === body.claimId && !record.completedValue) {
        const { claimId: _claimId, leaseUntil: _leaseUntil, ...pending } = record;
        await this.storage.put(storageKey, pending);
      }
      return Response.json({ released: true });
    }

    return Response.json(
      { code: 410, message: 'Unsupported Auth DO route. Auth data uses DB; OAuth transient state uses internal coordinator routes.' },
      { status: 410 },
    );
  }

  async alarm(): Promise<void> {
    const now = this.clock.now();
    let nextExpiry: number | null = null;
    const records = await this.storage.list<OAuthCoordinatorRecord>({
      prefix: 'oauth:',
    });
    for (const [key, record] of records) {
      const effectiveExpiry = Math.max(record.expiresAt, record.leaseUntil ?? 0);
      if (effectiveExpiry <= now) {
        await this.storage.delete(key);
      } else if (nextExpiry === null || effectiveExpiry < nextExpiry) {
        nextExpiry = effectiveExpiry;
      }
    }
    if (nextExpiry !== null) await this.storage.setAlarm(nextExpiry);
  }
}
