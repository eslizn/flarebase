export interface VectorRecord {
  id: string;
  values: number[];
  metadata?: Record<string, unknown>;
  namespace?: string;
}

export interface VectorMatch extends Omit<VectorRecord, 'values'> {
  score: number;
  values?: number[];
}

export interface VectorQueryOptions {
  topK?: number;
  filter?: Record<string, unknown>;
  namespace?: string;
  returnValues?: boolean;
  returnMetadata?: boolean | 'all' | 'indexed' | 'none';
}

export interface VectorQueryResult {
  matches: VectorMatch[];
  count: number;
}

export interface VectorMutation {
  /** Number accepted, not necessarily visible to queries on asynchronous providers. */
  count: number;
  mutationId?: string;
}

export interface VectorIndexDetails {
  vectorCount: number;
  dimensions: number;
  metric: string;
  id?: string;
  name?: string;
  processedUpToDatetime?: string | null;
  processedUpToMutation?: string | null;
}

export interface VectorIndex {
  readonly capabilities: { readonly queryById: boolean };
  upsert(vectors: VectorRecord[]): Promise<VectorMutation>;
  insert(vectors: VectorRecord[]): Promise<VectorMutation>;
  query(vector: number[], options?: VectorQueryOptions): Promise<VectorQueryResult>;
  queryById?(id: string, options?: VectorQueryOptions): Promise<VectorQueryResult>;
  getByIds(ids: string[]): Promise<Array<Omit<VectorRecord, 'values'> & { values?: number[] }>>;
  deleteByIds(ids: string[]): Promise<VectorMutation>;
  describe(): Promise<VectorIndexDetails>;
}
