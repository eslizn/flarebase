export type OAuthCompletionClaim =
  | { status: 'claimed'; value: string; claimId: string }
  | { status: 'completed'; value: string }
  | { status: 'in-progress' }
  | { status: 'missing' };

/** One-shot OAuth state plus fenced claims for retryable callback completion. */
export interface OAuthStateCoordinator {
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  consume(key: string): Promise<string | null>;
  claim(key: string, claimId: string, leaseMs?: number): Promise<OAuthCompletionClaim>;
  renew(key: string, claimId: string, leaseMs?: number): Promise<boolean>;
  checkpoint(key: string, claimId: string, value: string): Promise<void>;
  complete(key: string, claimId: string, value: string, ttlSeconds: number): Promise<void>;
  release(key: string, claimId: string): Promise<void>;
}
