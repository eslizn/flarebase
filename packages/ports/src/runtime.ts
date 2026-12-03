/** A Fetch request, or the equivalent header view exposed by an HTTP router. */
export type RuntimeHeaders = Request | {
  header(name: string): string | undefined;
  raw?: Request;
};

export type RuntimeRequest = RuntimeHeaders & { readonly url: string };

export interface RuntimeBackground {
  waitUntil(task: Promise<unknown>): void;
}

/** Runtime-owned clock, identifiers, request provenance, and optional lifetime extension. */
export interface RuntimePort {
  now(): number;
  uuid(): string;
  clientIp(request?: RuntimeHeaders): string | undefined;
  region(request: RuntimeHeaders): string | undefined;
  trustsProxy(request?: RuntimeHeaders): boolean;
  publicOrigin(request: RuntimeRequest): string;
  isSecure(request: RuntimeRequest): boolean;
  readonly background?: RuntimeBackground;
}
