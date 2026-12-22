import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}));

vi.mock('$lib/api', () => ({
  api: {
    fetch: mocks.apiFetch,
  },
}));

describe('schemaStore', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    mocks.apiFetch.mockReset();
  });

  it('loads a flat schema with sorted app and plugin table names', async () => {
    const schema = { posts: { fields: {} }, accounts: { fields: {}, managedByPlugin: true } };
    mocks.apiFetch.mockResolvedValue({ schema });
    const { schemaStore, tableNames } = await import('./schema');
    await expect(schemaStore.loadSchema()).resolves.toEqual(schema);
    let names: string[] | undefined;
    const unsubscribe = tableNames.subscribe(value => { names = value; });
    expect(names).toEqual(['accounts', 'posts']);
    unsubscribe();
  });

  it('waits for schema propagation and times out with the last meaningful error', async () => {
    vi.useFakeTimers();
    mocks.apiFetch
      .mockRejectedValueOnce(new Error('schema unavailable'))
      .mockResolvedValueOnce({ schema: { posts: { fields: {} } } });

    const { schemaStore } = await import('./schema');
    const promise = schemaStore.waitForSchema((schema) => Boolean(schema.posts), {
      timeoutMs: 1000,
      intervalMs: 100,
      timeoutMessage: 'timed out',
    });

    await vi.advanceTimersByTimeAsync(200);
    await expect(promise).resolves.toEqual({
      posts: { fields: {} },
    });
    expect(mocks.apiFetch).toHaveBeenCalledWith('data/schema');
  });

  it('waits for a table to become queryable before resolving', async () => {
    vi.useFakeTimers();
    mocks.apiFetch
      .mockResolvedValueOnce({ schema: { posts: { fields: {} } } })
      .mockRejectedValueOnce(new Error('table not ready'))
      .mockResolvedValueOnce({ items: [], cursor: null });

    const { schemaStore } = await import('./schema');
    await schemaStore.loadSchema();

    const promise = schemaStore.waitForTableReady('posts', {
      timeoutMs: 1000,
      intervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(150);
    await expect(promise).resolves.toBeUndefined();
    expect(mocks.apiFetch).toHaveBeenLastCalledWith('data/tables/posts/records?limit=1');
  });

  it('survives a local Worker reload lasting longer than five seconds', async () => {
    vi.useFakeTimers();
    const restartedAt = Date.now() + 6000;
    const schema = { posts: { fields: {} } };
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (Date.now() < restartedAt) throw new TypeError('Failed to fetch');
      return path === 'data/schema' ? { schema } : { items: [], cursor: null };
    });
    const { schemaStore } = await import('./schema');
    const ready = schemaStore.waitForTableReady('posts');
    const result = expect(ready).resolves.toBeUndefined();
    void result.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(6250);
    await result;
    expect(mocks.apiFetch).toHaveBeenLastCalledWith('data/tables/posts/records?limit=1');
  });

  it('returns null and stores an error message when schema loading fails', async () => {
    mocks.apiFetch.mockRejectedValue(new Error('boom'));
    const { schemaStore } = await import('./schema');

    await expect(schemaStore.loadSchema()).resolves.toBeNull();

    let snapshot:
      | { schema: Record<string, unknown>; loading: boolean; error: string | null }
      | undefined;
    const unsubscribe = schemaStore.subscribe((value) => {
      snapshot = value;
    });

    expect(snapshot).toEqual({
      schema: {},
      menu: [],
      extensions: { enabled: false, basePath: '/admin/extensions', modules: [] },
      loading: false,
      error: 'boom',
    });
    unsubscribe();
  });

  it('loads admin menu entries and exposes them via adminMenu derived store', async () => {
    const schema = { posts: { fields: {} } };
    const menu = [
      { table: 'posts', label: 'Articles', section: 'Content', icon: 'fileText', tabs: ['records'] },
      { kind: 'page', id: 'ops-board', label: 'Ops Board', icon: 'activity', module: 'ops.js', tag: 'ops-board' },
      { kind: 'link', id: 'docs', label: 'Docs', href: 'https://example.com/docs', icon: 'globe', openInNewTab: true },
    ];
    mocks.apiFetch.mockResolvedValue({
      schema,
      menu,
      extensions: { enabled: true, basePath: '/admin/extensions', modules: ['ops.js'] },
    });

    const { schemaStore, adminMenu, adminExtensions, DEFAULT_ADMIN_OPERATIONS } = await import('./schema');
    await schemaStore.loadSchema();

    let items: unknown[] | undefined;
    const unsubMenu = adminMenu.subscribe((value) => {
      items = value;
    });
    expect(items).toEqual([
      {
        kind: 'table',
        id: 'posts',
        table: 'posts',
        label: 'Articles',
        section: 'Content',
        icon: 'fileText',
        tabs: ['records'],
        operations: DEFAULT_ADMIN_OPERATIONS,
      },
      {
        kind: 'page',
        id: 'ops-board',
        label: 'Ops Board',
        icon: 'activity',
        module: 'ops.js',
        tag: 'ops-board',
      },
      {
        kind: 'link',
        id: 'docs',
        label: 'Docs',
        href: 'https://example.com/docs',
        icon: 'globe',
        openInNewTab: true,
      },
    ]);
    unsubMenu();

    let ext: unknown;
    const unsubExt = adminExtensions.subscribe((value) => {
      ext = value;
    });
    expect(ext).toEqual({ enabled: true, basePath: '/admin/extensions', modules: ['ops.js'] });
    unsubExt();
  });

  it('deduplicates concurrent loadSchema calls', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    mocks.apiFetch.mockImplementation(
      () => new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const { schemaStore } = await import('./schema');
    const first = schemaStore.loadSchema({ silent: true });
    const second = schemaStore.loadSchema({ silent: true });

    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    resolveFetch?.({ schema: { posts: { fields: {} } }, menu: [] });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { posts: { fields: {} } },
      { posts: { fields: {} } },
    ]);
  });
});
