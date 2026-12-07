import { afterEach, describe, expect, it, vi } from 'vitest';
import { setConfig } from '../lib/runtime-config.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

afterEach(() => setConfig({}));

describe('room websocket client-IP trust boundary', () => {
  it.each([
    {
      label: 'Cloudflare ignores spoofed XFF',
      mode: 'cloudflare',
      expected: '198.51.100.20',
    },
    {
      label: 'unknown ingress ignores both forwarded headers',
      mode: 'unknown',
      expected: undefined,
    },
    {
      label: 'absent runtime identity fails closed',
      mode: undefined,
      expected: undefined,
    },
  ])('$label', async ({ mode, expected }) => {
    const { resolveRoomClientIp } = await import('../durable-objects/room-runtime-base.js');
    const env = {
      ...(mode ? { FLAREBASE_RUNTIME_MODE: mode } : {}),
    };
    const request = new Request('https://rooms.example.test/internal', {
      headers: {
        'CF-Connecting-IP': '198.51.100.20',
        'X-Forwarded-For': '10.0.0.8, 192.0.2.1',
      },
    });

    expect(resolveRoomClientIp(env as never, request)).toBe(expected);
  });
});
