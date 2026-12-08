import { expect, it } from 'vitest';
import { explicitColumnTargets, planConfiguredIndexes } from '../../lib/cloudflare/database/schema-upgrade.js';

it('reserves only columns supplied by explicit DDL on this table', () => {
  const ddl = [
    '-- rename for v2\n ALTER  TABLE main."posts" RENAME /* old field */ [old] TO "new"',
    "ALTER TABLE posts ADD COLUMN message TEXT DEFAULT 'ALTER TABLE posts ADD bogus TEXT'",
    "UPDATE posts SET message = 'ALTER TABLE posts ADD nope'",
    'ALTER TABLE elsewhere ADD COLUMN untouched TEXT',
    'ALTER TABLE posts RENAME TO other_table',
  ];
  expect([...explicitColumnTargets('posts', ddl.map((up, i) => ({ version: i + 2, description: 'test', up })))])
    .toEqual(['new', 'message']);
});

it('never drops a differently defined index with a framework name', () => {
  const existing = [{ name: 'idx_posts_x', sql: 'CREATE INDEX "idx_posts_x" ON "posts"("x" COLLATE NOCASE)' }];
  expect(() => planConfiguredIndexes('posts', [{ fields: ['x'], unique: true }], existing)).toThrow(/existing SQL differs/);
});

it('skips existing canonical indexes and emits DDL only for missing or toggled indexes', () => {
  const existing = [
    { name: 'idx_posts_title', sql: 'CREATE INDEX "idx_posts_title" ON "posts"("title")' },
    { name: 'idx_posts_slug', sql: 'CREATE INDEX "idx_posts_slug" ON "posts"("slug")' },
  ];
  expect(
    planConfiguredIndexes(
      'posts',
      [
        { fields: ['title'] },
        { fields: ['slug'], unique: true },
        { fields: ['authorId'] },
      ],
      existing,
    ),
  ).toEqual([
    'DROP INDEX "idx_posts_slug"',
    'CREATE UNIQUE INDEX IF NOT EXISTS "idx_posts_slug" ON "posts"("slug");',
    'CREATE INDEX IF NOT EXISTS "idx_posts_authorId" ON "posts"("authorId");',
  ]);
});
