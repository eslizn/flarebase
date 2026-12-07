import type { DatabasePatch, DatabaseRecord } from './table-operations.js';

export function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Reuse one numbered binding so snapshot comparisons do not use a parameter per column. */
function snapshotPredicate(expected: DatabaseRecord, firstParam: number) {
  const entries = Object.entries(expected).filter(([column]) => column !== 'id');
  return {
    where: [
      `"id" = ?${firstParam}`,
      ...entries.map(([column], i) => `${identifier(column)} COLLATE BINARY IS json_extract(?${firstParam + 1}, '$[${i}]')`),
    ].join(' AND '),
    params: entries.length ? [JSON.stringify(entries.map(([, value]) => value))] : [],
  };
}

export function insertStatement(target: string, values: DatabaseRecord) {
  const columns = Object.keys(values);
  const write = columns.length
    ? `(${columns.map(identifier).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    : 'DEFAULT VALUES';
  return {
    sql: `INSERT INTO ${target} ${write} RETURNING *`,
    params: columns.map((column) => values[column] ?? null),
  };
}

export function updateStatement(target: string, id: string, expected: DatabaseRecord, patch: DatabasePatch) {
  const params: unknown[] = [];
  const set = Object.entries(patch).filter(([column]) => column !== 'id').map(([column, change]) => {
    const field = identifier(column);
    switch (change.kind) {
      case 'unset': return `${field} = NULL`;
      case 'set': return `${field} = ?${params.push(change.value ?? null)}`;
      case 'increment': return `${field} = COALESCE(${field}, 0) + ?${params.push(change.value)}`;
    }
  });
  const guard = snapshotPredicate(expected, params.length + 1);
  return {
    sql: set.length
      ? `UPDATE ${target} SET ${set.join(', ')} WHERE ${guard.where} RETURNING *`
      : `SELECT * FROM ${target} WHERE ${guard.where}`,
    params: [...params, id, ...guard.params],
    writes: set.length > 0,
    guard,
  };
}

export function deleteStatement(target: string, id: string, expected: DatabaseRecord) {
  const guard = snapshotPredicate(expected, 1);
  return { sql: `DELETE FROM ${target} WHERE ${guard.where} RETURNING *`, params: [id, ...guard.params] };
}

export function importStatement(target: string, row: DatabaseRecord, upsert: boolean) {
  const columns = Object.keys(row);
  const fields = columns.map(identifier).join(', ');
  const args = columns.map(() => '?').join(', ');
  let sql = `INSERT INTO ${target} (${fields}) VALUES (${args})`;
  if (upsert) {
    const assignments = columns.filter(field => field !== 'id' && field !== 'createdAt').map(field =>
      `${identifier(field)} = excluded.${identifier(field)}`);
    sql += assignments.length
      ? ` ON CONFLICT("id") DO UPDATE SET ${assignments.join(', ')}`
      : ' ON CONFLICT("id") DO NOTHING';
  }
  return { sql, params: columns.map(column => row[column] ?? null) };
}
