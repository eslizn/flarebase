import type { R2BucketGeneration, R2BucketTarget, TurnstileIdentity, WorkerIdentity } from '@flarebase/shared';

export interface DeployResourceIdentity {
  id: string;
  name: string;
}

/** The CLI journals attempts synchronously before and immediately after provisioning. */
export interface WranglerNamedResource {
  list(): DeployResourceIdentity[];
  create(name: string): DeployResourceIdentity;
  verifyOwned(resource: DeployResourceIdentity, options?: { allowMissing?: boolean }): Promise<boolean>;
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
export interface CloudflareDeployment {
  readonly database: WranglerNamedResource;
  readonly kv: WranglerNamedResource & {
  };
  readonly vectorIndex: {
    lookup(name: string): Promise<DeployVectorIndex | null>;
    create(input: { name: string; reservationTag: string; dimensions: number; metric: string }): Promise<DeployVectorIndex | null>;
    verify(proof: DeployVectorProof, options?: { allowMissing?: boolean }): Promise<boolean>;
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
    verify(proof: TurnstileIdentity, options?: { allowMissing?: boolean }): Promise<boolean>;
    deleteOwned(proof: TurnstileIdentity): Promise<void>;
  };
  publish(bundle: DeployBundle, output: DeployOutput): Promise<{ code: number; output: string }>;
}
