import { env, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';

const origin = 'http://localhost';
const headers = {
  'Content-Type': 'application/json',
  'X-FlareBase-Service-Key': 'test-service-key-for-admin',
};

async function post(path: string, body: unknown) {
  const response = await SELF.fetch(`${origin}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await response.json();
  expect(response.ok, JSON.stringify(data)).toBe(true);
  return data;
}

it('restores a dumped D1 namespace and removes records added after the backup', async () => {
  const title = `backup-${crypto.randomUUID()}`;
  const path = '/api/db/shared/tables/posts';
  const original = await post(path, { title }) as { id: string };
  const dump = await post('/admin/api/backup/dump-data', { namespace: 'shared' });
  const extra = await post(path, { title: `${title}-later` }) as { id: string };
  const db = env.DB_D1_SHARED as D1Database;
  const metadataKey = `backup-test:${crypto.randomUUID()}`;
  await db.prepare('INSERT INTO _meta (key, value) VALUES (?, ?)').bind(metadataKey, 'other namespace').run();

  await post('/admin/api/backup/restore-data', dump);

  const restored = await SELF.fetch(`${origin}${path}/${original.id}`, { headers });
  expect(restored.status).toBe(200);
  await expect(restored.json()).resolves.toMatchObject({ id: original.id, title });
  const deleted = await SELF.fetch(`${origin}${path}/${extra.id}`, { headers });
  expect(deleted.status).toBe(404);
  const metadata = await db.prepare('SELECT value FROM _meta WHERE key = ?').bind(metadataKey).first('value');
  expect(metadata).toBe('other namespace');
  await db.prepare('DELETE FROM _meta WHERE key = ?').bind(metadataKey).run();
});
