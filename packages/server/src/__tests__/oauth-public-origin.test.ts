import { describe, expect, it } from 'vitest';
import { resolveOAuthBaseUrl } from '../routes/oauth.js';
import type { Env } from '../types.js';

function env(mode: 'cloudflare' | 'local-development', config: Record<string, unknown>): Env {
  return {
    FLAREBASE_RUNTIME_MODE: mode,
    FLAREBASE_CONFIG: JSON.stringify(config),
  } as unknown as Env;
}

describe('OAuth public redirect origin', () => {
  it('keeps an explicit baseUrl authoritative over request and proxy headers', () => {
    const request = new Request('http://upstream.internal:8787/api/auth/oauth/google', {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'proxy.example.com',
      },
    });

    expect(resolveOAuthBaseUrl(env('cloudflare', {
      baseUrl: 'https://configured.example.com/',
    }), request)).toBe('https://configured.example.com');
  });

  it('ignores client forwarding headers in local development', () => {
    const request = new Request('http://127.0.0.1:8787/api/auth/oauth/google', {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'auth.example.com',
      },
    });

    expect(resolveOAuthBaseUrl(env('local-development', {}), request))
      .toBe('http://127.0.0.1:8787');
  });

  it('ignores spoofed forwarding headers in Cloudflare mode', () => {
    const request = new Request('https://edge.example.com/api/auth/oauth/google', {
      headers: {
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-Host': 'attacker.example',
      },
    });

    expect(resolveOAuthBaseUrl(env('cloudflare', {}), request))
      .toBe('https://edge.example.com');
  });

  it('ignores forwarding headers for a localhost request', () => {
    const request = new Request('http://localhost:8787/api/auth/oauth/google', {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'attacker.example',
      },
    });

    expect(resolveOAuthBaseUrl(env('local-development', {}), request)).toBe('http://localhost:8787');
  });

  it('permits release HTTP OAuth origins only on the CLI-owned local loopback boundary', () => {
    const config = { release: true, baseUrl: 'http://127.0.0.1:8787' };
    const localRequest = new Request('http://127.0.0.1:8787/api/auth/oauth/google', {
      headers: { 'CF-Connecting-IP': '127.0.0.1' },
    });
    expect(resolveOAuthBaseUrl(env('local-development', config), localRequest))
      .toBe('http://127.0.0.1:8787');

    const publicRequest = new Request('http://api.example.com/api/auth/oauth/google', {
      headers: { 'CF-Connecting-IP': '127.0.0.1' },
    });
    expect(() => resolveOAuthBaseUrl(env('local-development', config), publicRequest))
      .toThrow('must use HTTPS in release mode');

    const nonLoopbackPeer = new Request('http://127.0.0.1:8787/api/auth/oauth/google', {
      headers: { 'CF-Connecting-IP': '198.51.100.11' },
    });
    expect(() => resolveOAuthBaseUrl(env('local-development', config), nonLoopbackPeer))
      .toThrow('must use HTTPS in release mode');
  });
});
