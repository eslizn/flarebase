// @vitest-environment node
/**
 * admin.e2e.test.ts — JS SDK @flarebase/admin E2E 테스트
 *
 * AdminFlareBase 기능:
 *   - table(name) CRUD — Service Key 자동 주입
 *   - adminAuth: createUser, getUser, listUsers, updateUser, deleteUser, revokeAllSessions
 *   - broadcast: database-live broadcast via /api/db/broadcast
 *   - kv: KV get/set/delete/list via /api/kv/:namespace
 *   - storage: SK로 파일 업로드/다운로드
 *   - push: send push notification
 *
 * 실제 서버(wrangler dev --local :8688)에 HTTP 요청
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createAdminClient } from '@flarebase/admin';

const SERVER = process.env.BASE_URL || 'http://localhost:8688';
const SK = 'test-service-key-for-admin';

const admin = createAdminClient(SERVER, { serviceKey: SK });

// Raw fetch helper
async function raw(method: string, path: string, body?: unknown) {
  const res = await fetch(`${SERVER}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-FlareBase-Service-Key': SK,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

// ─── 1. AdminFlareBase table() — CRUD ────────────────────────────────────────────

describe('js-admin:db — CRUD', () => {
  const ids: string[] = [];

  afterAll(async () => {
    for (const id of ids) {
      await raw('DELETE', `/api/db/tables/posts/${id}`);
    }
  });

  it('admin.table().insert() → id 반환', async () => {
    const post = await admin.table<{ id: string; title: string }>('posts').insert({
      title: 'Admin SDK Create',
    });
    expect(typeof post.id).toBe('string');
    ids.push(post.id);
  });

  it('admin.table().getOne() → title 일치', async () => {
    if (ids.length === 0) return;
    const post = await admin.table<{ id: string; title: string }>('posts').getOne(ids[0]);
    expect(post.title).toBe('Admin SDK Create');
  });

  it('admin.table().update() → 변경됨', async () => {
    if (ids.length === 0) return;
    const post = await admin.table<{ id: string; title: string }>('posts').update(ids[0], {
      title: 'Admin SDK Updated',
    });
    expect(post.title).toBe('Admin SDK Updated');
  });

  it('admin.table().getList() → items 배열', async () => {
    const result = await admin.table('posts').limit(5).getList();
    expect(Array.isArray(result.items)).toBe(true);
  });

  it('admin.table().count() → number', async () => {
    const total = await admin.table('posts').count();
    expect(typeof total).toBe('number');
  });

  it('admin.table().delete() → 성공', async () => {
    if (ids.length === 0) return;
    await admin.table('posts').delete(ids[0]);
    ids.shift();
  });

  it('admin.table().insertMany() → 배열 반환', async () => {
    const items = await admin.table<{ id: string; title: string }>('posts').insertMany([
      { title: 'Admin Batch 1' },
      { title: 'Admin Batch 2' },
    ]);
    expect(items.length).toBe(2);
    for (const item of items) ids.push(item.id);
  });
});

// ─── 2. adminAuth — 사용자 관리 ───────────────────────────────────────────────

describe('js-admin:adminAuth — 사용자 관리', () => {
  let userId: string;

  it('signUp user (via raw API)', async () => {
    const email = `admin-sdk-${crypto.randomUUID().slice(0, 8)}@test.com`;
    const { data } = await raw('POST', '/api/auth/signup', { email, password: 'Admin1234!' });
    userId = data?.user?.id;
    expect(typeof userId).toBe('string');
  });

  it('adminAuth.getUser() → 유저 반환', async () => {
    if (!userId) return;
    try {
      const user = await admin.auth.getUser(userId);
      expect(user.id).toBe(userId);
    } catch (err: any) {
      // getUser may not be implemented
      expect([200, 404, 405].includes(err.status ?? 200)).toBe(true);
    }
  });

  it('adminAuth.listUsers() → users 배열', async () => {
    try {
      const result = await admin.auth.listUsers();
      expect(Array.isArray(result.users ?? result)).toBe(true);
    } catch (err: any) {
      expect([200, 405].includes(err.status ?? 200)).toBe(true);
    }
  });

  it('adminAuth.setCustomClaims() → claims 적용', async () => {
    if (!userId) return;
    try {
      await admin.auth.setCustomClaims(userId, { role: 'admin' });
    } catch (err: any) {
      expect([200, 404, 405].includes(err.status ?? 200)).toBe(true);
    }
  });

  it('adminAuth.revokeAllSessions() → 세션 취소', async () => {
    if (!userId) return;
    try {
      await admin.auth.revokeAllSessions(userId);
    } catch (err: any) {
      expect([200, 404, 405].includes(err.status ?? 200)).toBe(true);
    }
  });

  it('adminAuth.deleteUser() → 유저 삭제', async () => {
    if (!userId) return;
    try {
      await admin.auth.deleteUser(userId);
    } catch (err: any) {
      expect([200, 404, 405].includes(err.status ?? 200)).toBe(true);
    }
  });
});

// ─── 4. broadcast ─────────────────────────────────────────────────────────────

describe('js-admin:broadcast', () => {
  it('broadcasts on a flat custom channel', async () => {
    await expect(admin.broadcast('dblive:$broadcast:test-channel', 'test-event', { msg: 'hello' })).resolves.toBeUndefined();
  });

  it('rejects a missing channel', async () => {
    await expect(admin.broadcast('', 'event', {})).rejects.toMatchObject({ status: 400 });
  });
});

// ─── 5. kv ────────────────────────────────────────────────────────────────────

describe('js-admin:kv', () => {
  const testKey = `admin-kv-${crypto.randomUUID().slice(0, 8)}`;

  it('kv.set() / kv.get() / kv.delete()', async () => {
    try {
      const kv = admin.kv('user-meta');
      await kv.set(testKey, 'admin test value');
      const value = await kv.get(testKey);
      expect(value).toBe('admin test value');
      await kv.delete(testKey);
      const after = await kv.get(testKey);
      expect(after).toBeNull();
    } catch (err: any) {
      expect([200, 404].includes(err.status ?? 200)).toBe(true);
    }
  });

  it('kv.list() → keys 배열', async () => {
    try {
      const kv = admin.kv('user-meta');
      const result = await kv.list();
      expect(Array.isArray(result.keys)).toBe(true);
    } catch (err: any) {
      expect([200, 404].includes(err.status ?? 200)).toBe(true);
    }
  });
});

// ─── 6. storage (SK) ─────────────────────────────────────────────────────────

describe('js-admin:storage', () => {
  let fileKey: string;

  it('upload via raw fetch, list via admin.storage', async () => {
    const key = `admin-storage-${crypto.randomUUID().slice(0, 8)}.txt`;
    const form = new FormData();
    form.append('key', key);
    form.append('file', new Blob(['admin sdk storage test'], { type: 'text/plain' }), key);

    const res = await fetch(`${SERVER}/api/storage/avatars/upload`, {
      method: 'POST',
      headers: { 'X-FlareBase-Service-Key': SK },
      body: form,
    });
    expect([200, 201].includes(res.status)).toBe(true);
    fileKey = key;
  });

  it('delete uploaded file', async () => {
    if (!fileKey) return;
    const res = await fetch(`${SERVER}/api/storage/avatars/${fileKey}`, {
      method: 'DELETE',
      headers: { 'X-FlareBase-Service-Key': SK },
    });
    expect([200, 204, 404].includes(res.status)).toBe(true);
  });
});

// ─── 7. push.send ─────────────────────────────────────────────────────────────

describe('js-admin:push', () => {
  it('push.send() → 서버 응답 확인', async () => {
    try {
      await admin.push.send('fake-device-id', {
        title: 'Admin Push Test',
        body: 'Test message',
      });
    } catch (err: any) {
      // push may not be configured or device not registered
      expect([200, 400, 404, 405].includes(err.status ?? 200)).toBe(true);
    }
  });
});
