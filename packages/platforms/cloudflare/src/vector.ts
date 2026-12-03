import type {
  VectorIndexDetails, VectorMatch, VectorMutation, VectorPort, VectorQueryOptions, VectorRecord,
} from '@flarebase/ports';

type BindingVector = Omit<VectorRecord, 'values'> & { values?: number[] | Float32Array | Float64Array };
type BindingQuery = { count: number; matches: Array<BindingVector & { score: number }> };
type BindingMutation = { count: number } | { mutationId: string };
type BindingDetails = Partial<VectorIndexDetails> & {
  vectorsCount?: number;
  config?: { dimensions?: number; metric?: string };
};

interface VectorizeBinding {
  upsert(vectors: VectorRecord[]): Promise<BindingMutation>;
  insert(vectors: VectorRecord[]): Promise<BindingMutation>;
  query(vector: number[], options?: VectorQueryOptions): Promise<BindingQuery>;
  queryById?(id: string, options?: VectorQueryOptions): Promise<BindingQuery>;
  getByIds(ids: string[]): Promise<BindingVector[]>;
  deleteByIds(ids: string[]): Promise<BindingMutation>;
  describe(): Promise<BindingDetails>;
}

const BATCH_SIZE = 20;
const requiredMethods = ['upsert', 'insert', 'query', 'getByIds', 'deleteByIds', 'describe'] as const;

function isVectorize(value: unknown): value is VectorizeBinding {
  return value !== null && typeof value === 'object'
    && requiredMethods.every(method => typeof (value as Record<string, unknown>)[method] === 'function');
}

function chunks<T>(values: T[]): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += BATCH_SIZE) {
    result.push(values.slice(offset, offset + BATCH_SIZE));
  }
  return result;
}

async function mutate<T>(values: T[], apply: (batch: T[]) => Promise<BindingMutation>): Promise<VectorMutation> {
  let count = 0;
  let mutationId: string | undefined;
  // Sequential dispatch retains acceptance order and never retries a partial mutation.
  for (const batch of chunks(values)) {
    const result = await apply(batch);
    count += 'count' in result ? result.count : batch.length;
    if ('mutationId' in result) mutationId = result.mutationId;
  }
  return { count, ...(mutationId ? { mutationId } : {}) };
}

function jsonVector(vector: BindingVector): Omit<VectorRecord, 'values'> & { values?: number[] } {
  return {
    id: vector.id,
    ...(vector.values !== undefined && { values: Array.from(vector.values) }),
    ...(vector.metadata !== undefined && { metadata: vector.metadata }),
    ...(vector.namespace && { namespace: vector.namespace }),
  };
}

function queryResult(result: BindingQuery): { matches: VectorMatch[]; count: number } {
  return {
    count: result.count,
    matches: result.matches.map(match => ({ ...jsonVector(match), score: match.score })),
  };
}

export function cloudflareVector(
  binding: unknown,
  defaults: Pick<VectorIndexDetails, 'dimensions' | 'metric'>,
): VectorPort | undefined {
  if (binding === undefined || binding === null) return undefined;
  if (!isVectorize(binding)) throw new Error('Invalid Cloudflare vector index binding.');
  const queryById = binding.queryById;
  return {
    capabilities: { queryById: typeof queryById === 'function' },
    upsert: (vectors) => mutate(vectors, batch => binding.upsert(batch)),
    insert: (vectors) => mutate(vectors, batch => binding.insert(batch)),
    query: async (vector, options) => queryResult(await binding.query(vector, options)),
    ...(typeof queryById === 'function' && {
      queryById: async (id: string, options?: VectorQueryOptions) => queryResult(await queryById.call(binding, id, options)),
    }),
    async getByIds(ids) {
      return (await Promise.all(chunks(ids).map(batch => binding.getByIds(batch)))).flat().map(jsonVector);
    },
    deleteByIds: (ids) => mutate(ids, batch => binding.deleteByIds(batch)),
    async describe() {
      const info = await binding.describe();
      return {
        vectorCount: info.vectorCount ?? info.vectorsCount ?? 0,
        dimensions: info.dimensions ?? info.config?.dimensions ?? defaults.dimensions,
        metric: info.metric ?? info.config?.metric ?? defaults.metric,
        ...('id' in info && { id: info.id }),
        ...('name' in info && { name: info.name }),
        ...('processedUpToDatetime' in info && { processedUpToDatetime: info.processedUpToDatetime }),
        ...('processedUpToMutation' in info && { processedUpToMutation: info.processedUpToMutation }),
      };
    },
  };
}
