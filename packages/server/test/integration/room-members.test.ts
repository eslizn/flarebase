import { describe, expect, it } from 'vitest';
import { useRoomProfile } from './room-test-profile.js';

const BASE = 'http://localhost';

async function createSession(email?: string): Promise<{
  accessToken: string;
  refreshToken: string;
  user: { id: string };
}> {
  const e = email ?? `room-members-${crypto.randomUUID().slice(0, 8)}@test.com`;
  const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: e, password: 'Room1234!' }),
  });
  return await res.json() as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  };
}

let wsCounter = 0;
async function createWS(profile: string, roomId: string): Promise<WebSocket> {
  await useRoomProfile(profile);
  const fakeIp = `10.2.${Math.floor(wsCounter / 256) % 256}.${wsCounter % 256}`;
  wsCounter++;
  const res = await (globalThis as any).SELF.fetch(
    `${BASE}/api/room?id=${encodeURIComponent(roomId)}`,
    { headers: { Upgrade: 'websocket', 'X-Forwarded-For': fakeIp } },
  );
  const ws = (res as any).webSocket;
  if (!ws) {
    throw new Error(`WebSocket upgrade failed: status=${res.status}`);
  }
  ws.accept();
  return ws;
}

function waitForFrame(
  ws: WebSocket,
  predicate: (msg: any) => boolean,
  timeout = 3000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout waiting for frame')), timeout);
    const handler = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.removeEventListener('message', handler);
          resolve(msg);
        }
      } catch {
        // Ignore invalid frames.
      }
    };
    ws.addEventListener('message', handler);
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      reject(new Error('WS closed'));
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WS error'));
    });
  });
}

function waitForKicked(ws: WebSocket, timeout = 1500): Promise<{ type: 'kicked'; code?: number }> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onError);
    };
    const onMessage = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (msg.type === 'kicked') {
          cleanup();
          resolve(msg);
        }
      } catch {
        // Ignore invalid frames.
      }
    };
    const onClose = (event: CloseEvent) => {
      cleanup();
      if (event.code === 4004) {
        resolve({ type: 'kicked', code: event.code });
      } else {
        reject(new Error(`WS closed with code ${event.code}`));
      }
    };
    const onError = () => {
      cleanup();
      reject(new Error('WS error'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timeout waiting for kicked signal'));
    }, timeout);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
  });
}

function recordFrames(
  ws: WebSocket,
  predicate: (msg: any) => boolean,
): { frames: any[]; stop: () => void } {
  const frames: any[] = [];
  const handler = (event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data as string);
      if (predicate(msg)) {
        frames.push(msg);
      }
    } catch {
      // Ignore invalid frames.
    }
  };
  ws.addEventListener('message', handler);
  return { frames, stop: () => ws.removeEventListener('message', handler) };
}

async function connectToRoomWithToken(
  profile: string,
  roomId: string,
  token: string,
): Promise<{
  ws: WebSocket;
  userId: string;
  connectionId: string;
  membersSync: any;
}> {
  const ws = await createWS(profile, roomId);

  ws.send(JSON.stringify({ type: 'auth', token }));
  const authMsg = await waitForFrame(ws, (msg) => msg.type === 'auth_success');

  ws.send(JSON.stringify({ type: 'join' }));
  await waitForFrame(ws, (msg) => msg.type === 'sync');
  const membersSync = await waitForFrame(ws, (msg) => msg.type === 'members_sync');

  return {
    ws,
    userId: authMsg.userId,
    connectionId: authMsg.connectionId,
    membersSync,
  };
}

async function connectToRoom(profile: string, roomId: string, email?: string) {
  const session = await createSession(email);
  const connection = await connectToRoomWithToken(profile, roomId, session.accessToken);
  return {
    ...connection,
    accessToken: session.accessToken,
  };
}

async function fetchRoomMetadata(profile: string, roomId: string): Promise<any> {
  await useRoomProfile(profile);
  const res = await (globalThis as any).SELF.fetch(
    `${BASE}/api/room/metadata?id=${encodeURIComponent(roomId)}`,
  );
  return await res.json();
}

async function waitForMetadata(profile: string, roomId: string, predicate: (meta: any) => boolean): Promise<any> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const meta = await fetchRoomMetadata(profile, roomId);
    if (predicate(meta)) {
      return meta;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timeout waiting for room metadata');
}

function uid(): string {
  return crypto.randomUUID().slice(0, 8);
}

describe('Rooms runtime — members', () => {
  it('emits members_sync and logical member_join events on join', async () => {
    const roomId = `members-join-${uid()}`;
    const first = await connectToRoom('test-members', roomId);

    expect(first.membersSync.members).toHaveLength(1);
    expect(first.membersSync.members[0].memberId).toBe(first.userId);
    expect(first.membersSync.members[0].connectionCount).toBe(1);

    const joinEventPromise = waitForFrame(
      first.ws,
      (msg) => msg.type === 'member_join',
    );
    const syncUpdatePromise = waitForFrame(
      first.ws,
      (msg) => msg.type === 'members_sync' && msg.members.length === 2,
    );

    const second = await connectToRoom('test-members', roomId);
    const joinEvent = await joinEventPromise;
    const syncUpdate = await syncUpdatePromise;

    expect(joinEvent.member.memberId).toBe(second.userId);
    expect(syncUpdate.members.map((member: any) => member.memberId)).toContain(second.userId);
    expect(second.membersSync.members).toHaveLength(2);

    first.ws.close();
    second.ws.close();
  });

  it('broadcasts latest-value member state changes and clears them explicitly', async () => {
    const roomId = `members-state-${uid()}`;
    const sender = await connectToRoom('test-members', roomId);
    const receiver = await connectToRoom('test-members', roomId);

    const stateUpdatePromise = waitForFrame(
      receiver.ws,
      (msg) => msg.type === 'member_state' && msg.member.memberId === sender.userId,
    );
    sender.ws.send(JSON.stringify({
      type: 'member_state',
      state: { typing: true, cursor: { x: 4, y: 8 } },
      requestId: 'member-state-set',
    }));

    const stateUpdate = await stateUpdatePromise;
    expect(stateUpdate.state).toEqual({ typing: true, cursor: { x: 4, y: 8 } });

    const metadata = await waitForMetadata(
      'test-members',
      roomId,
      (meta) => meta?.lastMemberEvent?.type === 'state',
    );
    expect(metadata.lastMemberEvent.memberId).toBe(sender.userId);
    expect(metadata.lastMemberEvent.state.typing).toBe(true);

    const clearPromise = waitForFrame(
      receiver.ws,
      (msg) =>
        msg.type === 'member_state' &&
        msg.member.memberId === sender.userId &&
        Object.keys(msg.state).length === 0,
    );
    sender.ws.send(JSON.stringify({
      type: 'member_state_clear',
      requestId: 'member-state-clear',
    }));

    const cleared = await clearPromise;
    expect(cleared.state).toEqual({});

    sender.ws.close();
    receiver.ws.close();
  });

  it('tracks multi-connection members without duplicating logical join events', async () => {
    const roomId = `members-multi-${uid()}`;
    const session = await createSession();
    const first = await connectToRoomWithToken('test-members', roomId, session.accessToken);

    const duplicateJoinEvents = recordFrames(
      first.ws,
      (msg) => msg.type === 'member_join',
    );
    const syncUpdatePromise = waitForFrame(
      first.ws,
      (msg) =>
        msg.type === 'members_sync' &&
        msg.members.length === 1 &&
        msg.members[0].memberId === first.userId &&
        msg.members[0].connectionCount === 2,
    );

    const second = await connectToRoomWithToken('test-members', roomId, session.accessToken);
    const syncUpdate = await syncUpdatePromise;
    duplicateJoinEvents.stop();

    expect(syncUpdate.members[0].connectionCount).toBe(2);
    expect(second.membersSync.members).toHaveLength(1);
    expect(second.membersSync.members[0].connectionCount).toBe(2);
    expect(duplicateJoinEvents.frames).toHaveLength(0);

    first.ws.close();
    second.ws.close();
  });

  it('keeps a member during reconnect grace and restores connectionCount without leave/join churn', async () => {
    const roomId = `members-reconnect-${uid()}`;
    const reconnecting = await createSession();
    const first = await connectToRoomWithToken('test-members', roomId, reconnecting.accessToken);
    const observer = await connectToRoom('test-members', roomId);
    const replacement = await createWS('test-members', roomId);
    const memberEventsDuringGrace = recordFrames(
      observer.ws,
      (msg) =>
        (msg.type === 'member_join' || msg.type === 'member_leave') &&
        msg.member.memberId === first.userId,
    );

    try {
      // Complete the HTTP upgrade and authentication before starting the short
      // reconnect grace period, so this exercises reconnection even on busy CI.
      const authenticated = waitForFrame(replacement, (msg) => msg.type === 'auth_success');
      replacement.send(JSON.stringify({ type: 'auth', token: reconnecting.accessToken }));
      await authenticated;

      const transientSyncPromise = waitForFrame(
        observer.ws,
        (msg) =>
          msg.type === 'members_sync' &&
          msg.members.some((member: any) => member.memberId === first.userId && member.connectionCount === 0),
        1000,
      );
      first.ws.close();
      await transientSyncPromise;

      const restoredSyncPromise = waitForFrame(
        observer.ws,
        (msg) =>
          msg.type === 'members_sync' &&
          msg.members.some((member: any) => member.memberId === first.userId && member.connectionCount === 1),
        1000,
      );
      const sync = waitForFrame(replacement, (msg) => msg.type === 'sync');
      const membersSync = waitForFrame(replacement, (msg) => msg.type === 'members_sync');
      replacement.send(JSON.stringify({ type: 'join' }));
      const [restoredSync] = await Promise.all([restoredSyncPromise, sync, membersSync]);

      const restoredMember = restoredSync.members.find((member: any) => member.memberId === first.userId);
      expect(restoredMember.connectionCount).toBe(1);

      const metadata = await waitForMetadata(
        'test-members',
        roomId,
        (meta) => meta?.lastSessionEvent?.type === 'reconnect',
      );
      expect(metadata.lastSessionEvent.userId).toBe(first.userId);
      expect(memberEventsDuringGrace.frames).toHaveLength(0);
    } finally {
      memberEventsDuringGrace.stop();
      first.ws.close();
      observer.ws.close();
      replacement.close();
    }
  });

  it('emits timeout leave when reconnect grace expires', async () => {
    const roomId = `members-timeout-${uid()}`;
    const leaver = await connectToRoom('test-members', roomId);
    const observer = await connectToRoom('test-members', roomId);

    const reconnectingSyncPromise = waitForFrame(
      observer.ws,
      (msg) =>
        msg.type === 'members_sync' &&
        msg.members.some((member: any) => member.memberId === leaver.userId && member.connectionCount === 0),
      1000,
    );
    const leavePromise = waitForFrame(
      observer.ws,
      (msg) => msg.type === 'member_leave' && msg.member.memberId === leaver.userId,
      1500,
    );

    leaver.ws.close();

    await reconnectingSyncPromise;
    const leaveEvent = await leavePromise;
    const finalSync = await waitForFrame(
      observer.ws,
      (msg) =>
        msg.type === 'members_sync' &&
        !msg.members.some((member: any) => member.memberId === leaver.userId),
      1000,
    );

    expect(leaveEvent.reason).toBe('timeout');
    expect(finalSync.members).toHaveLength(1);

    const metadata = await waitForMetadata(
      'test-members',
      roomId,
      (meta) => meta?.lastMemberEvent?.reason === 'timeout',
    );
    expect(metadata.lastMemberEvent.memberId).toBe(leaver.userId);
    expect(metadata.lastSessionEvent.type).toBe('disconnect-timeout');
    expect(metadata.lastSessionEvent.userId).toBe(leaver.userId);

    observer.ws.close();
  });

  it('emits kicked leave for logical members', async () => {
    const roomId = `members-kick-${uid()}`;
    const host = await connectToRoom('test-members', roomId);
    const target = await connectToRoom('test-members', roomId);

    // The wire contract is redundant by design: SDKs treat either the final
    // JSON frame or the authoritative 4004 close code as the same kicked
    // signal. The Workers test runtime may surface the close event first.
    const kickedPromise = waitForKicked(target.ws)
      .catch((error: unknown) => {
        throw new Error(`target kicked signal: ${error instanceof Error ? error.message : String(error)}`);
      });
    const leavePromise = waitForFrame(
      host.ws,
      (msg) => msg.type === 'member_leave' && msg.member.memberId === target.userId,
      1500,
    ).catch((error: unknown) => {
      throw new Error(`host member_leave frame: ${error instanceof Error ? error.message : String(error)}`);
    });
    const finalSyncPromise = waitForFrame(
      host.ws,
      (msg) =>
        msg.type === 'members_sync' &&
        !msg.members.some((member: any) => member.memberId === target.userId),
      1000,
    );

    host.ws.send(JSON.stringify({
      type: 'send',
      actionType: 'KICK_MEMBER',
      payload: { memberId: target.userId },
      requestId: 'kick-member',
    }));

    const actionResult = await waitForFrame(host.ws, (msg) => msg.type === 'action_result')
      .catch((error: unknown) => {
        throw new Error(`host action_result frame: ${error instanceof Error ? error.message : String(error)}`);
      });
    const kicked = await kickedPromise;
    const leaveEvent = await leavePromise;

    expect(actionResult.actionType).toBe('KICK_MEMBER');
    expect(kicked.type).toBe('kicked');
    expect(leaveEvent.reason).toBe('kicked');

    const finalSync = await finalSyncPromise;
    expect(finalSync.members).toHaveLength(1);

    host.ws.close();
  });
});
