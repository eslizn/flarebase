export const ROOM_ACTOR_PREFIX = 'room:';
export const MAX_ROOM_ID_BYTES = 120;

/** Validate the exact identity used in actor names and WebSocket tags. */
export function isRoomId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ROOM_ID_BYTES
    || value !== value.trim()) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return false;
  }
  const encoded = new TextEncoder().encode(value);
  return encoded.byteLength <= MAX_ROOM_ID_BYTES && new TextDecoder().decode(encoded) === value;
}

export function roomActorName(roomId: string): string {
  return ROOM_ACTOR_PREFIX + roomId;
}
