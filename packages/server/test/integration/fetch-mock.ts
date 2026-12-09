/**
 * Stand-in for the `fetchMock` export removed from `cloudflare:test`.
 * The Worker and the test share one isolate, so patching global `fetch`
 * intercepts outbound requests the same way the old undici mock did.
 */

type Match<T> = T | RegExp | ((value: T) => boolean);

interface InterceptOptions {
  path: Match<string>;
  method?: Match<string>;
  body?: Match<string>;
  headers?: Record<string, string | RegExp | ((value: string) => boolean)> | ((headers: Record<string, string>) => boolean);
  query?: Record<string, unknown>;
}

interface Dispatch {
  origin: Match<string>;
  path: Match<string>;
  method?: Match<string>;
  body?: Match<string>;
  headers?: InterceptOptions['headers'];
  query?: Record<string, unknown>;
  persist: boolean;
  remaining: number;
  status: number;
  data: BodyInit | undefined;
  responseHeaders?: Record<string, string>;
  delayMs: number;
  error?: Error;
}

function matches(value: string, matcher: Match<string> | undefined): boolean {
  if (matcher === undefined) return true;
  if (typeof matcher === 'function') return matcher(value);
  if (matcher instanceof RegExp) return matcher.test(value);
  return value === matcher;
}

function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

class MockScope {
  constructor(private readonly dispatch: Dispatch) {}

  delay(waitInMs: number): this {
    this.dispatch.delayMs = waitInMs;
    return this;
  }

  persist(): this {
    this.dispatch.persist = true;
    return this;
  }

  times(repeatTimes: number): this {
    this.dispatch.persist = false;
    this.dispatch.remaining = repeatTimes;
    return this;
  }
}

class MockInterceptor {
  private readonly dispatch: Dispatch;

  constructor(origin: Match<string>, options: InterceptOptions, dispatches: Dispatch[]) {
    this.dispatch = {
      origin,
      path: options.path,
      method: options.method,
      body: options.body,
      headers: options.headers,
      query: options.query,
      persist: false,
      remaining: 1,
      status: 200,
      data: undefined,
      delayMs: 0,
    };
    dispatches.push(this.dispatch);
  }

  reply(
    statusCode: number,
    data?: BodyInit,
    responseOptions?: { headers?: Record<string, string> },
  ): MockScope {
    this.dispatch.status = statusCode;
    this.dispatch.data = data;
    this.dispatch.responseHeaders = responseOptions?.headers;
    return new MockScope(this.dispatch);
  }
}

class FetchMock {
  private readonly dispatches: Dispatch[] = [];
  private original: typeof globalThis.fetch | null = null;
  private active = false;
  private allowNetConnect = true;

  constructor() {
    this.activate();
  }

  get(origin: Match<string>): { intercept: (options: InterceptOptions) => MockInterceptor } {
    return {
      intercept: (options) => new MockInterceptor(origin, options, this.dispatches),
    };
  }

  activate(): void {
    if (this.active) return;
    this.original = globalThis.fetch;
    globalThis.fetch = (input, init) => this.handle(input, init);
    this.active = true;
  }

  deactivate(): void {
    if (!this.active || !this.original) return;
    globalThis.fetch = this.original;
    this.original = null;
    this.active = false;
    this.allowNetConnect = true;
  }

  disableNetConnect(): void {
    this.allowNetConnect = false;
  }

  enableNetConnect(): void {
    this.allowNetConnect = true;
  }

  private async handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text();
    const dispatch = this.dispatches.find((candidate) => this.matchesDispatch(candidate, request, url, body));

    if (!dispatch) {
      if (!this.allowNetConnect) {
        throw new TypeError(`fetch mock blocked unmatched request ${request.method} ${request.url}`);
      }
      if (!this.original) throw new TypeError('fetch mock is active without an original fetch');
      return this.original(input, init);
    }

    if (!dispatch.persist) {
      dispatch.remaining -= 1;
      if (dispatch.remaining <= 0) {
        const index = this.dispatches.indexOf(dispatch);
        if (index >= 0) this.dispatches.splice(index, 1);
      }
    }

    if (dispatch.delayMs > 0) {
      await new Promise((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(request.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        };
        const timer = setTimeout(() => {
          request.signal.removeEventListener('abort', abort);
          resolve(undefined);
        }, dispatch.delayMs);
        if (request.signal.aborted) {
          abort();
          return;
        }
        request.signal.addEventListener('abort', abort, { once: true });
      });
    }
    if (dispatch.error) throw dispatch.error;

    return new Response(dispatch.data ?? null, {
      status: dispatch.status,
      headers: dispatch.responseHeaders,
    });
  }

  private matchesDispatch(dispatch: Dispatch, request: Request, url: URL, body: string): boolean {
    if (!dispatch.persist && dispatch.remaining <= 0) return false;
    if (!matches(url.origin, dispatch.origin)) return false;
    const method = request.method.toUpperCase();
    const expectedMethod = dispatch.method === undefined
      ? 'GET'
      : typeof dispatch.method === 'string'
        ? undefined
        : dispatch.method;
    if (typeof dispatch.method === 'string') {
      if (method !== dispatch.method.toUpperCase()) return false;
    } else if (!matches(method, expectedMethod)) {
      return false;
    }
    const path = `${url.pathname}${url.search}`;
    if (typeof dispatch.path === 'string') {
      if (dispatch.path !== url.pathname && dispatch.path !== path) return false;
    } else if (!matches(url.pathname, dispatch.path) && !matches(path, dispatch.path)) {
      return false;
    }
    if (dispatch.body !== undefined && !matches(body, dispatch.body)) return false;
    if (dispatch.query) {
      for (const [key, value] of Object.entries(dispatch.query)) {
        if (url.searchParams.get(key) !== String(value)) return false;
      }
    }
    if (typeof dispatch.headers === 'function') {
      if (!dispatch.headers(headerRecord(request.headers))) return false;
    } else if (dispatch.headers) {
      for (const [key, matcher] of Object.entries(dispatch.headers)) {
        if (!matches(request.headers.get(key) ?? '', matcher)) return false;
      }
    }
    return true;
  }
}

export const fetchMock = new FetchMock();
