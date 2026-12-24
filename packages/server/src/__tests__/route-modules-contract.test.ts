/**
 * Contract test for decomposed route domain modules under src/routes/auth/ and src/routes/oauth/.
 *
 * Ensures every submodule is directly referenced by tests and that the mounted
 * authRoute and oauthRoute produce the exact same OpenAPI paths, HTTP methods,
 * and operationIds under /api/auth/* as the committed packages/server/openapi.json.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { authRoute } from '../routes/auth.js';
import { oauthRoute } from '../routes/oauth.js';

// Direct imports covering every submodule under src/routes/auth/ and src/routes/oauth/
import { getAuthDb } from '../routes/auth/shared.js';
import { registerAuthPasswordRoutes } from '../routes/auth/password.js';
import { registerAuthMagicLinkRoutes } from '../routes/auth/magic-link.js';
import { registerAuthPhoneOtpRoutes } from '../routes/auth/phone-otp.js';
import { registerAuthEmailOtpRoutes } from '../routes/auth/email-otp.js';
import { registerAuthMfaRoutes } from '../routes/auth/mfa.js';
import { registerAuthSessionsAccountRoutes } from '../routes/auth/sessions-account.js';
import { registerAuthPasskeysRoutes } from '../routes/auth/passkeys.js';
import { registerAuthProfileIdentitiesRoutes } from '../routes/auth/profile-identities.js';
import { registerAuthVerificationWechatRoutes } from '../routes/auth/verification-wechat.js';
import { isOAuthMfaRequired } from '../routes/oauth/shared.js';
import { processOAuthCallback } from '../routes/oauth/callback-core.js';
import { registerOAuthSignInRoutes } from '../routes/oauth/signin-routes.js';
import { registerOAuthLinkRoutes } from '../routes/oauth/link-routes.js';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head']);
const OPENAPI_PATH = resolve(fileURLToPath(new URL('../../openapi.json', import.meta.url).href));

type OpenApiDocLike = {
  paths?: Record<string, Record<string, { operationId?: string }>>;
};

function collectAuthOperations(doc: OpenApiDocLike): Array<{ key: string; operationId: string | undefined }> {
  const entries: Array<{ key: string; operationId: string | undefined }> = [];
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    if (!path.startsWith('/api/auth/')) continue;
    // /api/auth/admin/* is mounted separately by routes/admin-auth.ts
    if (path.startsWith('/api/auth/admin/')) continue;
    for (const [method, operation] of Object.entries(methods ?? {})) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue;
      entries.push({
        key: `${method.toUpperCase()} ${path}`,
        operationId: operation?.operationId,
      });
    }
  }
  return entries.sort((a, b) => a.key.localeCompare(b.key));
}

describe('decomposed auth and oauth route modules', () => {
  it('exports all domain registrars and shared helpers', () => {
    const authExports = [
      getAuthDb,
      registerAuthPasswordRoutes,
      registerAuthMagicLinkRoutes,
      registerAuthPhoneOtpRoutes,
      registerAuthEmailOtpRoutes,
      registerAuthMfaRoutes,
      registerAuthSessionsAccountRoutes,
      registerAuthPasskeysRoutes,
      registerAuthProfileIdentitiesRoutes,
      registerAuthVerificationWechatRoutes,
    ];
    const oauthExports = [
      isOAuthMfaRequired,
      processOAuthCallback,
      registerOAuthSignInRoutes,
      registerOAuthLinkRoutes,
    ];

    for (const fn of [...authExports, ...oauthExports]) {
      expect(typeof fn).toBe('function');
    }
  });

  it('preserves exact /api/auth/* OpenAPI method, path, and operationId parity', () => {
    const app = new OpenAPIHono<HonoEnv>();
    app.route('/api/auth', authRoute);
    app.route('/api/auth/oauth', oauthRoute);

    const generatedDoc = app.getOpenAPIDocument({
      openapi: '3.1.0',
      info: { title: 'test', version: '1.0.0' },
    }) as unknown as OpenApiDocLike;
    const committedDoc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf-8')) as OpenApiDocLike;

    expect(collectAuthOperations(generatedDoc)).toEqual(collectAuthOperations(committedDoc));
  });
});
