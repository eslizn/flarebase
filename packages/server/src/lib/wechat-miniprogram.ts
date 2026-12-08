/**
 * WeChat Mini Program (`jscode2session`) authentication helper.
 */
import { FlareBaseError } from '@flarebase/shared';
import { parseConfig } from './runtime-config.js';

export const WECHAT_MINIPROGRAM_PROVIDER_ID = 'wechat-mp';

const WECHAT_SESSION_URL = 'https://api.weixin.qq.com/sns/jscode2session';
const WECHAT_FETCH_TIMEOUT_MS = 10_000;
const WECHAT_RESPONSE_MAX_BYTES = 64 * 1024;
const MAX_CODE_LENGTH = 512;

export interface WeChatMiniProgramCredentials {
  enabled: boolean;
  appId: string;
  appSecret: string;
}

export interface WeChatMiniProgramSession {
  openid: string;
  unionid?: string;
}

export function resolveWeChatMiniProgramConfig(env: unknown): WeChatMiniProgramCredentials | null {
  const config = parseConfig(env);
  const wechat = config?.auth?.miniPrograms?.wechat;
  if (!wechat || wechat.enabled !== true) {
    return null;
  }

  const appId = typeof wechat.appId === 'string' ? wechat.appId.trim() : '';
  const appSecret = typeof wechat.appSecret === 'string' ? wechat.appSecret.trim() : '';
  if (!appId || !appSecret) {
    return null;
  }

  return {
    enabled: true,
    appId,
    appSecret,
  };
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > WECHAT_RESPONSE_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new FlareBaseError(502, 'WeChat authentication response exceeded size limit.', undefined, 'upstream-error');
  }

  if (!response.body) {
    throw new FlareBaseError(502, 'WeChat authentication returned an empty response.', undefined, 'upstream-error');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > WECHAT_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new FlareBaseError(502, 'WeChat authentication response exceeded size limit.', undefined, 'upstream-error');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new FlareBaseError(502, 'WeChat authentication returned invalid JSON.', undefined, 'upstream-error');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FlareBaseError(502, 'WeChat authentication returned an unexpected payload.', undefined, 'upstream-error');
  }

  return parsed as Record<string, unknown>;
}

export async function exchangeWeChatMiniProgramCode(
  code: string,
  credentials: { appId: string; appSecret: string },
  fetchFn: typeof fetch = fetch,
): Promise<WeChatMiniProgramSession> {
  const trimmedCode = typeof code === 'string' ? code.trim() : '';
  if (!trimmedCode || trimmedCode.length > MAX_CODE_LENGTH) {
    throw new FlareBaseError(
      400,
      `WeChat login code must be between 1 and ${MAX_CODE_LENGTH} characters.`,
      undefined,
      'invalid-input',
    );
  }

  const appId = credentials.appId.trim();
  const appSecret = credentials.appSecret.trim();
  if (!appId || !appSecret) {
    throw new FlareBaseError(
      404,
      'WeChat Mini Program authentication is not configured.',
      undefined,
      'provider-not-configured',
    );
  }

  const url = new URL(WECHAT_SESSION_URL);
  url.searchParams.set('appid', appId);
  url.searchParams.set('secret', appSecret);
  url.searchParams.set('js_code', trimmedCode);
  url.searchParams.set('grant_type', 'authorization_code');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WECHAT_FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchFn(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch {
    throw new FlareBaseError(502, 'Failed to reach WeChat authentication service.', undefined, 'upstream-error');
  } finally {
    clearTimeout(timer);
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new FlareBaseError(502, 'WeChat authentication redirects are not allowed.', undefined, 'upstream-error');
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new FlareBaseError(
      502,
      `WeChat jscode2session failed with HTTP ${response.status}.`,
      undefined,
      'upstream-error',
    );
  }

  const payload = await readBoundedJson(response);
  const errcode = Number(payload.errcode ?? 0);
  if (errcode !== 0) {
    const errmsg = typeof payload.errmsg === 'string' ? payload.errmsg.trim() : '';
    const detail = errmsg ? `WeChat jscode2session rejected code (errcode=${errcode}: ${errmsg}).` : `WeChat jscode2session rejected code (errcode=${errcode}).`;
    throw new FlareBaseError(401, detail, undefined, 'invalid-oauth-code');
  }

  const openid = typeof payload.openid === 'string' ? payload.openid.trim() : '';
  if (!openid) {
    throw new FlareBaseError(401, 'WeChat jscode2session returned no openid.', undefined, 'invalid-oauth-code');
  }

  const unionid = typeof payload.unionid === 'string' && payload.unionid.trim()
    ? payload.unionid.trim()
    : undefined;

  return unionid ? { openid, unionid } : { openid };
}
