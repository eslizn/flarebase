export const mutationTargets = Object.freeze([
  'src/lib/query-engine.ts',
  'src/lib/validation.ts',
  'src/lib/cloudflare/database/schema.ts',
  'src/lib/uuid.ts',
  'src/lib/errors.ts',
  'src/lib/cidr.ts',
  'src/lib/password.ts',
  'src/lib/business-table-storage.ts',
  'src/lib/runtime-config.ts',
  'src/lib/service-key.ts',
]);

export function filterMutationTargets(paths) {
  const configured = new Set(mutationTargets);
  const files = Array.isArray(paths) ? paths : paths.split(/\r?\n/);
  return files.map((file) => file.trim()).filter((file) => configured.has(file));
}
