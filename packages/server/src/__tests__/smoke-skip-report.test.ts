import { readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import spec from '../../openapi.json';

interface SmokeSkipEntry {
  method: string;
  path: string;
  operationId: string;
  reasonCode: string;
  reasonDescription: string;
}

interface SmokeSkipReport {
  totalRoutes: number;
  skippedRouteCount: number;
  summaryByReason: Record<string, number>;
  skippedRoutes: SmokeSkipEntry[];
}

const REPORT_PATH = resolve(
  fileURLToPath(new URL('../../test/integration/generated/smoke-skip-report.json', import.meta.url).href),
);

function readReport(): SmokeSkipReport {
  return JSON.parse(readFileSync(REPORT_PATH, 'utf-8')) as SmokeSkipReport;
}

describe('smoke skip report', () => {
  it('covers all smoke-testable OpenAPI operations with no skipped routes', () => {
    const report = readReport();
    const methods = new Set(['get', 'post', 'put', 'delete', 'patch']);
    const operationCount = Object.values(spec.paths)
      .flatMap((path) => Object.keys(path))
      .filter((method) => methods.has(method)).length;

    expect(report.totalRoutes).toBe(operationCount);
    expect(report.skippedRouteCount).toBe(0);
    expect(report.summaryByReason).toEqual({});
    expect(report.skippedRoutes).toEqual([]);
  });

  it('keeps skipped routes sorted and unique', () => {
    const report = readReport();
    const serialize = (entry: SmokeSkipEntry) => (
      `${entry.reasonCode}:${entry.path}:${entry.method}:${entry.operationId}`
    );
    const sortedEntries = [...report.skippedRoutes].sort((a, b) => (
      a.reasonCode.localeCompare(b.reasonCode)
      || a.path.localeCompare(b.path)
      || a.method.localeCompare(b.method)
      || a.operationId.localeCompare(b.operationId)
    ));

    expect(report.skippedRoutes).toEqual(sortedEntries);
    expect(new Set(report.skippedRoutes.map(serialize)).size).toBe(report.skippedRoutes.length);
  });

  it('requires every skipped route to explain itself', () => {
    const report = readReport();

    for (const entry of report.skippedRoutes) {
      expect(entry.reasonCode.trim().length, `${entry.operationId} is missing reasonCode.`).toBeGreaterThan(0);
      expect(
        entry.reasonDescription.trim().length,
        `${entry.operationId} is missing reasonDescription.`,
      ).toBeGreaterThan(0);
    }
  });
});
