import {
  type CommittedRow,
  type InsertInput,
  type TableRef,
} from '../../src/table.js';

interface PostRow {
  [key: string]: unknown;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

declare const posts: TableRef<PostRow>;

async function consumeCommittedInsertRow(): Promise<void> {
  const input: InsertInput<PostRow> = { title: 'Synthetic post' };
  // @ts-expect-error Insert request data does not guarantee storage-owned fields.
  const inputIsNotCommitted: CommittedRow<PostRow> = input;
  const directCommitted: CommittedRow<PostRow> = await posts.insert(input);
  void directCommitted.createdAt;
  void inputIsNotCommitted;
}

void consumeCommittedInsertRow;
