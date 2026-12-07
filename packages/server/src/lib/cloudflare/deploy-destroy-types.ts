import type { R2BucketGeneration, TurnstileIdentity, WorkerIdentity } from '@flarebase/shared';

export interface DeployResourceIdentity {
  id: string;
  name: string;
}

export interface DeployVectorProof {
  name: string;
  createdOn: string;
  reservationTag: string;
}

/** Account-bound management used when an existing deployment removes itself. */
export interface CloudflareDeploymentCleanup {
  verifyWorker(proof: WorkerIdentity): Promise<void>;
  verifyDatabase(proof: DeployResourceIdentity): Promise<void>;
  verifyKv(proof: DeployResourceIdentity): Promise<void>;
  verifyVectorIndex(proof: DeployVectorProof): Promise<void>;
  verifyBucket(proof: R2BucketGeneration): Promise<void>;
  verifyCaptcha(proof: TurnstileIdentity): Promise<void>;

  deleteWorker(proof: WorkerIdentity): Promise<void>;
  deleteBucket(proof: R2BucketGeneration, purge: boolean): Promise<void>;
  deleteCaptcha(proof: TurnstileIdentity): Promise<void>;
  /** The caller must have verified each immutable identity in the bound account. */
  deleteVerifiedDatabase(id: string): Promise<DeployDeleteResult>;
  deleteVerifiedKv(id: string): Promise<DeployDeleteResult>;
  deleteVerifiedVectorIndex(name: string): Promise<DeployDeleteResult>;
}

export type DeployDeleteResult =
  | { ok: true }
  | { ok: false; error: string };
