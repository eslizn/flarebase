import type { RuntimeHeaders } from './runtime-types.js';

function readHeader(reader: RuntimeHeaders, name: string): string | undefined {
  if (reader instanceof Request) return reader.headers.get(name) ?? undefined;
  return reader.header(name) ?? reader.raw?.headers.get(name) ?? undefined;
}

function runtimeMode(env: unknown): unknown {
  return env && typeof env === 'object' && 'FLAREBASE_RUNTIME_MODE' in env
    ? env.FLAREBASE_RUNTIME_MODE : undefined;
}

/** The hosted ingress and the CLI's local proxy supply this header. Never use X-Forwarded-For. */
export function getTrustedClientIp(env: unknown, reader?: RuntimeHeaders): string | undefined {
  const mode = runtimeMode(env);
  if (!reader || (mode !== 'cloudflare' && mode !== 'local-development')) return undefined;
  return (readHeader(reader, 'cf-connecting-ip') ?? readHeader(reader, 'CF-Connecting-IP'))
    ?.split(',')[0]?.trim() || undefined;
}

export function getCloudflareRegion(env: unknown, reader: RuntimeHeaders): string | undefined {
  const mode = runtimeMode(env);
  if (mode !== 'cloudflare' && mode !== 'local-development') return undefined;
  const raw = reader instanceof Request ? reader : reader.raw;
  const colo = (raw as (Request & { cf?: { colo?: unknown } }) | undefined)?.cf?.colo;
  if (typeof colo === 'string' && /^[A-Z]{3}$/.test(colo)) return colo;
  if (mode !== 'cloudflare') return undefined;
  const ray = readHeader(reader, 'cf-ray');
  return ray ? /-([A-Z]{3})$/.exec(ray)?.[1] : undefined;
}
