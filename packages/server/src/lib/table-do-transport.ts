import { DatabaseWriteConflict, type BusinessTableStorage, type DatabaseQuery, type ResponseCursorStore } from './cloudflare/database/table-operations.js';
import { FlareBaseError } from '@flarebase/shared';

export const tableObjectName = (name: string): string => `flarebase:table:${name.toLowerCase()}`;

type RecordMethods = Omit<BusinessTableStorage, 'capabilities' | 'query' | 'schema' | 'responseCursors' | 'searchRelated'>;
type Operations = {
  [K in keyof RecordMethods]: Parameters<RecordMethods[K]> extends [string, ...infer R] ? R : never;
} & {
  prepare: [];
  queryRead: [string | undefined, ...Parameters<DatabaseQuery['read']>];
  queryCount: [string | undefined, ...Parameters<DatabaseQuery['count']>];
} & {
  [K in keyof ResponseCursorStore as `cursor:${K}`]: Parameters<ResponseCursorStore[K]>;
};

export type TableObjectCommand = {
  [K in keyof Operations]: { table: string; method: K; args: Operations[K] };
}[keyof Operations];

export async function executeTableObjectCommand(port: BusinessTableStorage, command: TableObjectCommand): Promise<unknown> {
  const { table, method, args } = command;
  switch (method) {
    case 'prepare': return null;
    case 'queryRead': return (await port.query(table, args[0] ?? undefined)).read(args[1]);
    case 'queryCount': return (await port.query(table, args[0] ?? undefined)).count(args[1]);
    case 'readRecordsByField': return port.readRecordsByField(table, ...args);
    case 'readEqualRecords': return port.readEqualRecords(table, ...args);
    case 'importRecords': return port.importRecords(table, ...args);
    case 'readRecord': return port.readRecord(table, ...args);
    case 'readRecords': return port.readRecords(table, ...args);
    case 'insertRecord': return port.insertRecord(table, ...args);
    case 'updateRecord': return port.updateRecord(table, ...args);
    case 'deleteRecord': return port.deleteRecord(table, ...args);
    case 'commitBatch': return port.commitBatch(table, ...args);
    case 'cursor:ensureReady': return port.responseCursors.ensureReady();
    case 'cursor:findByToken': return port.responseCursors.findByToken(...args);
    case 'cursor:findByRecord':
      if (args[0] !== table) throw new FlareBaseError(400, 'Invalid table cursor scope.');
      return port.responseCursors.findByRecord(...args);
    case 'cursor:create':
      if (args[0]?.tableName !== table) throw new FlareBaseError(400, 'Invalid table cursor scope.');
      return port.responseCursors.create(...args);
    case 'cursor:touch': return port.responseCursors.touch(...args);
    case 'cursor:deleteByToken': return port.responseCursors.deleteByToken(...args);
    case 'cursor:deleteExpired': return port.responseCursors.deleteExpired(...args);
    default: throw new FlareBaseError(400, 'Unknown table storage operation.');
  }
}

/** Worker side of the private, structured table protocol. */
export function createTableStorageStub(binding: DurableObjectNamespace, table: string): BusinessTableStorage {
  const stub = binding.get(binding.idFromName(tableObjectName(table)));
  function assertTable(name: string) {
    if (table !== name) throw new FlareBaseError(404, 'Unknown business table.');
  }
  async function run<T, K extends keyof Operations = keyof Operations>(method: K, ...args: Operations[K]): Promise<T> {
    const response = await stub.fetch('https://table-storage.internal/operation', {
      method: 'POST',
      body: JSON.stringify({ table, method, args }),
    });
    const result = await response.json<{ value: T; conflict?: true; message?: string }>();
    if (response.ok) return result.value;
    if (result.conflict) throw new DatabaseWriteConflict();
    throw new FlareBaseError(response.status, result.message ?? 'DO table storage is unavailable.');
  }
  return {
    capabilities: { search: true, relations: false },
    schema: {
      async ensureReady() { await run('prepare'); },
      findReferencingTable() { return undefined; },
      async renameTable() { throw new FlareBaseError(400, 'DO tables cannot be renamed.'); },
    },
    responseCursors: {
      ensureReady: () => run('cursor:ensureReady'),
      findByToken: (...args) => run('cursor:findByToken', ...args),
      findByRecord: (...args) => run('cursor:findByRecord', ...args),
      create: (...args) => run('cursor:create', ...args),
      touch: (...args) => run('cursor:touch', ...args),
      deleteByToken: (...args) => run('cursor:deleteByToken', ...args),
      deleteExpired: (...args) => run('cursor:deleteExpired', ...args),
    },
    async query(name, search) {
      assertTable(name);
      return {
        read: options => run('queryRead', search, options),
        count: options => run('queryCount', search, options),
      };
    },
    async searchRelated() { throw new FlareBaseError(400, 'Related search requires D1 tables.'); },
    readRecordsByField(name, ...args) { assertTable(name); return run('readRecordsByField', ...args); },
    readEqualRecords(name, ...args) { assertTable(name); return run('readEqualRecords', ...args); },
    importRecords(name, ...args) { assertTable(name); return run('importRecords', ...args); },
    readRecord(name, ...args) { assertTable(name); return run('readRecord', ...args); },
    readRecords(name, ...args) { assertTable(name); return run('readRecords', ...args); },
    insertRecord(name, ...args) { assertTable(name); return run('insertRecord', ...args); },
    updateRecord(name, ...args) { assertTable(name); return run('updateRecord', ...args); },
    deleteRecord(name, ...args) { assertTable(name); return run('deleteRecord', ...args); },
    commitBatch(name, ...args) { assertTable(name); return run('commitBatch', ...args); },
  };
}
