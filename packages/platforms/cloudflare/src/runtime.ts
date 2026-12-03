import type {
  RuntimeBackground, RuntimeHeaders, RuntimePort, RuntimeRequest,
} from '@flarebase/ports';

export const SELF_HOST_GATEWAY_AUTHORITY_HEADER = 'x-flarebase-self-host-gateway';
const GATEWAY_SECRET_PATTERN = /^[a-f0-9]{64}$/;

function readHeader(reader: RuntimeHeaders, name: string): string | undefined {
  if (reader instanceof Request) return reader.headers.get(name) ?? undefined;
  return reader.header(name) ?? reader.raw?.headers?.get(name) ?? undefined;
}

function first(value: string | undefined): string | undefined {
  return value?.split(',')[0]?.trim() || undefined;
}

function sameProof(left: string, right: string): boolean {
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function forwardedProtocol(reader: RuntimeHeaders): 'http:' | 'https:' | undefined {
  const value = first(readHeader(reader, 'x-forwarded-proto') ?? readHeader(reader, 'X-Forwarded-Proto'))?.toLowerCase();
  if (value === 'http' || value === 'https') return `${value}:`;
  return undefined;
}

function forwardedOrigin(reader: RuntimeRequest, url: URL): string {
  const protocol = forwardedProtocol(reader);
  if (protocol) url.protocol = protocol;

  const host = first(readHeader(reader, 'x-forwarded-host'));
  if (!host || /[\\/@\s]/.test(host)) return url.origin;
  try {
    const target = new URL(`${url.protocol}//${host}`);
    if (!target.username && !target.password && target.pathname === '/' && !target.search && !target.hash) {
      return target.origin;
    }
  } catch {
    // A malformed forwarded host cannot replace the request host.
  }
  return url.origin;
}

export function cloudflareRuntime(
  authority: {
    mode?: unknown;
    gatewaySecret?: unknown;
    operatorProxyOptIn?: () => boolean;
  } = {},
  execution?: RuntimeBackground,
): RuntimePort {
  const { mode, gatewaySecret, operatorProxyOptIn } = authority;
  const ingressIsEdge = mode === 'cloudflare' || mode === 'local-development';

  function trustsProxy(reader?: RuntimeHeaders): boolean {
    if (mode !== 'self-hosted') return false;
    if (gatewaySecret !== undefined) {
      // An invalid or absent gateway proof must not fall back to operator opt-in.
      const proof = reader && readHeader(reader, SELF_HOST_GATEWAY_AUTHORITY_HEADER);
      return typeof gatewaySecret === 'string' && GATEWAY_SECRET_PATTERN.test(gatewaySecret)
        && typeof proof === 'string' && GATEWAY_SECRET_PATTERN.test(proof)
        && sameProof(gatewaySecret, proof);
    }
    return operatorProxyOptIn?.() === true;
  }

  return {
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    clientIp(reader) {
      if (!reader) return undefined;
      if (trustsProxy(reader)) {
        return first(readHeader(reader, 'x-forwarded-for') ?? readHeader(reader, 'X-Forwarded-For'));
      }
      if (!ingressIsEdge) return undefined;
      return first(readHeader(reader, 'cf-connecting-ip') ?? readHeader(reader, 'CF-Connecting-IP'));
    },
    region(reader) {
      if (!ingressIsEdge) return undefined;
      try {
        const raw = reader instanceof Request ? reader : reader.raw;
        const colo = (raw as (Request & { cf?: { colo?: unknown } }) | undefined)?.cf?.colo;
        if (typeof colo === 'string' && /^[A-Z]{3}$/.test(colo)) return colo;
      } catch {
        // A host without accessible request metadata may still have an edge trace header.
      }
      // This header is trusted only at the hosted Cloudflare ingress, not in local or self-hosted workerd.
      if (mode !== 'cloudflare') return undefined;
      const ray = readHeader(reader, 'cf-ray');
      return ray ? /-([A-Z]{3})$/.exec(ray)?.[1] : undefined;
    },
    trustsProxy,
    publicOrigin(reader) {
      const url = new URL(reader.url);
      return trustsProxy(reader) ? forwardedOrigin(reader, url) : url.origin;
    },
    isSecure(reader) {
      return new URL(reader.url).protocol === 'https:'
        || (trustsProxy(reader) && forwardedProtocol(reader) === 'https:');
    },
    ...(execution ? { background: { waitUntil: (task) => execution.waitUntil(task) } } : {}),
  };
}
