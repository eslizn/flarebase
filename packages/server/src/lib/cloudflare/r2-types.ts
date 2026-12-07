export interface StorageHttpMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

export interface StorageMetadata {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploadedAt: Date;
  readonly httpMetadata?: StorageHttpMetadata;
  readonly customMetadata?: Record<string, string>;
}

export interface StorageObject extends StorageMetadata {
  readonly body: ReadableStream<Uint8Array>;
}

export function hasStorageBody(object: StorageMetadata | StorageObject): object is StorageObject {
  return 'body' in object && object.body !== undefined;
}

export type StorageContent = ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | Blob | string;

export interface StorageGetOptions {
  ifMatch?: string;
  range?: { offset: number; length: number };
}

export interface StorageWriteMetadata {
  httpMetadata?: StorageHttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface StoragePutOptions extends StorageWriteMetadata {
  condition?: { kind: 'if-absent' } | { kind: 'if-match'; etag: string };
}

export interface StorageListOptions {
  prefix?: string;
  delimiter?: string;
  cursor?: string;
  limit?: number;
  include?: Array<'httpMetadata' | 'customMetadata'>;
}

export type StoragePage = {
  objects: StorageMetadata[];
  delimitedPrefixes: string[];
} & ({ truncated: false } | { truncated: true; cursor: string });

export interface StoragePart {
  partNumber: number;
  etag: string;
}

export interface StorageMultipartUpload {
  readonly uploadId: string;
  uploadPart(partNumber: number, content: StorageContent): Promise<StoragePart>;
  complete(parts: readonly StoragePart[]): Promise<StorageMetadata>;
  abort(): Promise<void>;
}

/** The object store behind both public files and private single-use grant state. */
export interface ObjectStorage {
  head(key: string): Promise<StorageMetadata | null>;
  /** Missing keys return null; a failed precondition returns metadata without a body. */
  get(key: string, options?: StorageGetOptions): Promise<StorageObject | StorageMetadata | null>;
  /** Preconditions must be evaluated atomically with the write; mismatch returns null. */
  put(key: string, content: StorageContent | null, options?: StoragePutOptions): Promise<StorageMetadata | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: StorageListOptions): Promise<StoragePage>;
  createMultipartUpload(key: string, options?: StorageWriteMetadata): Promise<StorageMultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): StorageMultipartUpload;
}
