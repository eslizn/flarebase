import { env, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';

function nextFrame(ws: WebSocket, type: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    }
    function onMessage(event: MessageEvent) {
      const message = JSON.parse(event.data as string) as Record<string, unknown>;
      const failed = message.type === 'error' || message.type === 'action_error';
      if (message.type !== type && !failed) return;
      cleanup();
      if (failed) reject(new Error(JSON.stringify(message)));
      else resolve(message);
    }
    function onClose() {
      cleanup();
      reject(new Error('Room socket closed while waiting for ' + type));
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Room frame ' + type));
    }, 4_000);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
  });
}

it('shares primary D1 between Room metadata authorization, a real WebSocket action, and the business table routes', async () => {
  const base = 'http://localhost';
  await SELF.fetch(base + '/api/health');
  const original = parseConfig();
  _resetD1SchemaCache();
  const tableName = 'primary_room_scores';
  const id = 'room-score-' + crypto.randomUUID();
  const actorId = 'primary-room:' + crypto.randomUUID();
  const otherRoomId = actorId + '/分室';
  const tablePath = base + '/api/db/tables/' + tableName;
  const secret = { 'X-FlareBase-Service-Key': env.SERVICE_KEY as string };
  let socket: WebSocket | null = null;
  setConfig({
    release: true,
    auth: { emailAuth: true },
    serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
    database: { tables: {
      [tableName]: {
        schema: { score: { type: 'number' } },
        access: { read: false, insert: false, update: false, delete: false },
      },
    } },
    room: {
      public: { join: true, action: true },
      access: {
        async metadata(auth, roomId, ctx) {
          if (!auth) return false;
          return roomId === otherRoomId || (roomId === actorId
            && (await ctx.admin.table<{ score: number }>(tableName).getOne(id)).score === 3);
        },
      },
      state: { actions: {
        async SET_SCORE(payload, room, _sender, ctx) {
          const table = ctx.admin.table<{ score: number }>(tableName);
          if (payload.score !== 7) throw new Error('Invalid test score');
          const result = await table.doc(id).update({ score: payload.score });
          let internalTableStatus: number | undefined;
          try {
            await ctx.admin.table('_users').getOne('blocked');
          } catch (error) {
            internalTableStatus = (error as { status?: number }).status;
          }
          room.setSharedState(() => ({ score: result.score, internalTableStatus }));
          room.setMetadata({ score: result.score });
          return { score: result.score, internalTableStatus, roomId: room.roomId };
        },
      } },
    },
  });
  try {
    const signup = await SELF.fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: actorId.replace(':', '-') + '@example.test', password: 'LocalRoomTest123!' }),
    });
    expect(signup.status).toBe(201);
    const { accessToken } = await signup.json<{ accessToken: string }>();
    const auth = { Authorization: 'Bearer ' + accessToken };
    expect((await SELF.fetch(tablePath, {
      method: 'POST', headers: { ...secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, score: 3 }),
    })).status).toBe(201);

    const roomPath = base + '/api/room';
    const selector = '?id=' + encodeURIComponent(actorId);
    const metadataUrl = roomPath + '/metadata' + selector;
    expect((await SELF.fetch(metadataUrl)).status).toBe(403);
    expect((await SELF.fetch(metadataUrl, { headers: auth })).status).toBe(200);
    expect((await SELF.fetch(tablePath + '/' + id, { headers: auth })).status).toBe(403);

    const upgrade = await SELF.fetch(roomPath + selector, {
      headers: { Upgrade: 'websocket', 'X-Forwarded-For': '10.24.10.11' },
    });
    expect(upgrade.status).toBe(101);
    socket = upgrade.webSocket!;
    socket.accept();
    const authenticated = nextFrame(socket, 'auth_success');
    socket.send(JSON.stringify({ type: 'auth', token: accessToken }));
    await authenticated;
    const joined = nextFrame(socket, 'sync');
    socket.send(JSON.stringify({ type: 'join' }));
    await joined;
    const action = nextFrame(socket, 'action_result');
    socket.send(JSON.stringify({ type: 'send', actionType: 'SET_SCORE', payload: { score: 7 }, requestId: 'write-primary' }));
    await expect(action).resolves.toMatchObject({ requestId: 'write-primary', result: { score: 7, internalTableStatus: 404, roomId: actorId } });
    expect((await SELF.fetch(metadataUrl, { headers: auth })).status).toBe(403);
    const named = env.ROOMS.get(env.ROOMS.idFromName('room:' + actorId));
    const writtenRoom = await named.fetch('http://room.internal/summary' + selector);
    expect(writtenRoom.status).toBe(200);
    await expect(writtenRoom.json()).resolves.toMatchObject({ roomId: actorId, metadata: { score: 7 } });

    const other = await SELF.fetch(roomPath + '/summary?id=' + encodeURIComponent(otherRoomId), { headers: auth });
    expect(other.status).toBe(200);
    await expect(other.json()).resolves.toMatchObject({
      roomId: otherRoomId, metadata: {}, occupancy: { activeMembers: 0, activeConnections: 0 },
    });
    const conflicting = await named.fetch('http://room.internal/summary?id=' + encodeURIComponent(otherRoomId));
    expect(conflicting.status).toBe(400);
    const row = await SELF.fetch(tablePath + '/' + id, { headers: secret });
    expect(row.status).toBe(200);
    await expect(row.json()).resolves.toMatchObject({ id, score: 7 });
    await expect((env.DB as D1Database).prepare('SELECT score FROM primary_room_scores WHERE id = ?')
      .bind(id).first('score')).resolves.toBe(7);
  } finally {
    socket?.close();
    setConfig(original);
  }
});
