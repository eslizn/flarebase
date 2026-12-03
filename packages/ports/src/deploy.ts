import type { R2BucketGeneration, R2BucketTarget, TurnstileIdentity, WorkerIdentity } from '@flarebase/shared';

export interface DeployResourceIdentity {
  id: string;
  name: string;
}

/** The CLI journals attempts synchronously before and immediately after provisioning. */
export interface DeployNamedResourcePort {
  list(): DeployResourceIdentity[];
  create(name: string): DeployResourceIdentity;
  verifyOwned(resource: DeployResourceIdentity): Promise<void>;
  /** The caller must first verify its completed ownership record in this account. */
  deleteVerified(id: string): Promise<void>;
}

export type DeployedWorkerIdentity = WorkerIdentity & { deployed: boolean; tags: string[] };

export interface DeployBundle {
  cwd: string;
  configPath?: string;
  secretsPath?: string;
}

export interface DeployOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface DeployVectorIndex {
  name: string;
  createdOn: string | null;
  reservationTag: string | null;
  dimensions: number | null;
  metric: string | null;
}

export interface DeployVectorProof {
  name: string;
  createdOn: string;
  reservationTag: string;
}

export interface DeployLease {
  accountId: string;
  databaseId: string;
  owner: string;
  expiresAt: number;
}

export interface DeployWorkerSnapshot {
  state: 'absent' | 'no-deployment' | 'active';
  versions: Array<{ versionId: string; percentage: number }>;
}

export interface DeployCaptchaWidget {
  name: string;
  siteKey: string;
  secretKey?: string;
  hostnames?: string[];
  mode?: string;
  createdOn?: string;
}

/** Provider effects for one deployment account. Manifest authority and prompts belong to the CLI. */
export interface DeployPort {
  readonly database: DeployNamedResourcePort;
  readonly kv: DeployNamedResourcePort & {
    writeOwnershipManifest(namespaceId: string, serializedManifest: string): void;
  };
  readonly vectorIndex: {
    lookup(name: string): Promise<DeployVectorIndex | null>;
    create(input: { name: string; reservationTag: string; dimensions: number; metric: string }): Promise<DeployVectorIndex | null>;
    verify(proof: DeployVectorProof): Promise<void>;
    deleteOwned(proof: DeployVectorProof): Promise<void>;
  };
  readonly worker: {
    lookup(name: string): Promise<DeployedWorkerIdentity | null>;
    verifyDomain(workerName: string, hostname: string): Promise<boolean>;
    listSecretNames(): Set<string>;
    verify(proof: WorkerIdentity, options?: { allowMissing?: boolean }): Promise<DeployedWorkerIdentity | null>;
    create(name: string, reservationTag: string): Promise<DeployedWorkerIdentity>;
    deleteOwned(proof: WorkerIdentity): Promise<void>;
  };
  readonly buckets: {
    lookup(target: R2BucketTarget): Promise<R2BucketGeneration | null>;
    verify(proof: R2BucketGeneration, options?: { allowMissing?: boolean }): Promise<boolean>;
    create(target: R2BucketTarget): Promise<R2BucketGeneration>;
    deleteOwned(proof: R2BucketGeneration, purge?: boolean): Promise<void>;
  };
  readonly captchaLease: {
    acquire(databaseId: string): Promise<DeployLease>;
    renew(lease: DeployLease): Promise<DeployLease>;
    release(lease: DeployLease): Promise<void>;
  };
  readonly captcha: {
    listWidgets(name: string): Promise<Array<Pick<DeployCaptchaWidget, 'name' | 'siteKey'>>>;
    readWidget(siteKey: string): Promise<DeployCaptchaWidget>;
    createWidget(name: string, hostnames: string[]): Promise<DeployCaptchaWidget>;
    setHostnames(widget: DeployCaptchaWidget, hostnames: string[], phase: 'stage' | 'finalize'): Promise<void>;
    deploymentSnapshot(workerName: string): Promise<DeployWorkerSnapshot>;
    readVersionBindings(workerName: string, versionId: string): Promise<{ siteKey: string | null; hostnameBinding?: string }>;
    verify(proof: TurnstileIdentity): Promise<void>;
    deleteOwned(proof: TurnstileIdentity): Promise<void>;
  };
  publish(bundle: DeployBundle, output: DeployOutput): Promise<{ code: number; output: string }>;
}

/** Account-bound management used when an existing deployment removes itself. */
export interface DeployDestroyPort {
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
