import type {
  StorageContent, StorageGetOptions, StorageHttpMetadata, StorageListOptions, StorageMetadata,
  StorageMultipartUpload, StoragePart, StoragePort, StorageWriteMetadata,
} from '@flarebase/ports';

interface R2Metadata {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
  httpMetadata?: StorageHttpMetadata;
  customMetadata?: Record<string, string>;
}

interface R2Multipart {
  readonly uploadId: string;
  uploadPart(partNumber: number, content: StorageContent): Promise<StoragePart>;
  complete(parts: StoragePart[]): Promise<R2Metadata>;
  abort(): Promise<void>;
}

/** Binding subset used by the port; this module does not import a platform SDK. */
export interface R2StorageBinding {
  head(key: string): Promise<R2Metadata | null>;
  get(
    key: string,
    options?: { onlyIf?: { etagMatches: string }; range?: StorageGetOptions['range'] },
  ): Promise<(R2Metadata & { body?: ReadableStream<Uint8Array> }) | null>;
  put(
    key: string,
    content: StorageContent | null,
    options?: StorageWriteMetadata & { onlyIf?: { etagMatches: string } | { etagDoesNotMatch: '*' } },
  ): Promise<R2Metadata | null>;
  list(options?: StorageListOptions): Promise<{
    objects: R2Metadata[];
    delimitedPrefixes: string[];
  } & ({ truncated: false } | { truncated: true; cursor: string })>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(key: string, options?: StorageWriteMetadata): Promise<R2Multipart>;
  resumeMultipartUpload(key: string, uploadId: string): R2Multipart;
}

function metadata(object: R2Metadata): StorageMetadata {
  return {
    key: object.key,
    size: object.size,
    etag: object.etag,
    uploadedAt: object.uploaded,
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata,
  };
}

function multipart(upload: R2Multipart): StorageMultipartUpload {
  return {
    uploadId: upload.uploadId,
    uploadPart: (number, content) => upload.uploadPart(number, content),
    complete: async (parts) => metadata(await upload.complete([...parts])),
    abort: () => upload.abort(),
  };
}

export function createR2Storage(binding: R2StorageBinding): StoragePort {
  return {
    async head(key) {
      const object = await binding.head(key);
      return object ? metadata(object) : null;
    },
    async get(key, options) {
      const object = options
        ? await binding.get(key, {
          ...(options.ifMatch === undefined ? {} : { onlyIf: { etagMatches: options.ifMatch } }),
          ...(options.range === undefined ? {} : { range: options.range }),
        })
        : await binding.get(key);
      if (!object) return null;
      const result = metadata(object);
      const body = object.body;
      return body === undefined ? result : { ...result, body };
    },
    async put(key, content, options) {
      const { condition, ...metadataOptions } = options ?? {};
      const onlyIf = condition?.kind === 'if-absent'
        ? { etagDoesNotMatch: '*' as const }
        : condition?.kind === 'if-match' ? { etagMatches: condition.etag } : undefined;
      const object = await binding.put(key, content, options
        ? { ...metadataOptions, ...(onlyIf ? { onlyIf } : {}) }
        : undefined);
      return object ? metadata(object) : null;
    },
    delete: (keys) => binding.delete(keys),
    async list(options) {
      const page = await binding.list(options);
      const objects = page.objects.map(metadata);
      // Don't derive continuation from page size: R2 can return fewer than limit.
      return page.truncated
        ? { objects, delimitedPrefixes: page.delimitedPrefixes, truncated: true, cursor: page.cursor }
        : { objects, delimitedPrefixes: page.delimitedPrefixes, truncated: false };
    },
    createMultipartUpload: async (key, options) => multipart(await binding.createMultipartUpload(key, options)),
    resumeMultipartUpload: (key, uploadId) => multipart(binding.resumeMultipartUpload(key, uploadId)),
  };
}
