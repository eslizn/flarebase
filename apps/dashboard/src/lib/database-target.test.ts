import { describe, expect, it } from 'vitest';
import { buildAdminRecordsPath, buildTableHref } from './database-target';

describe('flat database links', () => {
  it('encodes table names and attaches record filters', () => {
    expect(buildAdminRecordsPath('audit items', { params: { limit: 5, search: 'foo bar' } }))
      .toBe('data/tables/audit%20items/records?limit=5&search=foo+bar');
    expect(buildAdminRecordsPath('posts')).toBe('data/tables/posts/records');
  });

  it('keeps cross-table searches and tab selection without an instance selector', () => {
    expect(buildTableHref('/admin', 'tasks', { search: '  row-1  ', tab: 'schema' }))
      .toBe('/admin/database/tables/tasks?search=row-1&tab=schema');
    expect(buildTableHref('/admin', 'posts', { tab: 'records' })).toBe('/admin/database/tables/posts');
  });

  it('routes registered tables to collections when preferMenu is provided', () => {
    const preferMenu = [{ table: 'posts' }];
    expect(buildTableHref('/admin', 'posts', { preferMenu, search: 'hello' }))
      .toBe('/admin/collections/posts?search=hello');
    expect(buildTableHref('/admin', 'tasks', { preferMenu, search: 'hello' }))
      .toBe('/admin/database/tables/tasks?search=hello');
  });
});
