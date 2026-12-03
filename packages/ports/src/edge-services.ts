/** Reads static assets through the application's configured resource store. */
export interface AssetsPort {
  fetch(request: Request): Promise<Response>;
}

/** Consumes one request from a provider-configured ceiling for this identity. */
export interface RateLimitPort {
  consume(key: string): Promise<boolean>;
}

/** The configurable fixed window applied before any provider ceiling. */
export interface WindowRateLimitPort {
  check(key: string, limit: number, windowSec: number): boolean;
  getRetryAfter(key: string): number;
  reset(): void;
}

export type CaptchaVerification =
  | { status: 'verified'; action?: string; hostname?: string }
  | { status: 'rejected'; reasons: string[] }
  | { status: 'unavailable'; transient: boolean };

export interface CaptchaPort {
  verify(input: { token: string; clientIp?: string }): Promise<CaptchaVerification>;
}
