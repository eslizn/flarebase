/**
 * Contract test for decomposed route domain modules under src/routes/{auth,oauth,storage,admin}/.
 *
 * Ensures every submodule is directly referenced by tests and that the mounted
 * authRoute, oauthRoute, storageRoute, and adminRoute produce the exact same
 * OpenAPI paths, HTTP methods, and operationIds as packages/server/openapi.json.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { authRoute } from '../routes/auth.js';
import { oauthRoute } from '../routes/oauth.js';
import { storageRoute } from '../routes/storage.js';
import { adminRoute } from '../routes/admin.js';

// Direct imports covering every submodule under src/routes/auth/ and src/routes/oauth/
import { getAuthDb as getAuthDomainDb } from '../routes/auth/shared.js';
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

// Direct imports covering every submodule under src/routes/storage/
import { createSignedToken } from '../routes/storage/signed-tokens.js';
import { validateStorageKey } from '../routes/storage/shared.js';
import { registerStorageUploadRoutes } from '../routes/storage/upload.js';
import { registerStorageMetadataRoutes } from '../routes/storage/object-metadata.js';
import {
  registerStorageMultipartResumeRoute,
  registerStorageMultipartRoutes,
} from '../routes/storage/multipart.js';
import { registerStorageObjectIoRoutes } from '../routes/storage/object-io.js';
import { registerStorageSignedUrlRoutes } from '../routes/storage/signed-urls.js';

// Direct imports covering every submodule under src/routes/admin/
import { getAuthDb as getAdminAuthDb } from '../routes/admin/shared.js';
import { registerAdminAuthRoutes } from '../routes/admin/auth.js';
import { registerAdminTablesRoutes } from '../routes/admin/tables.js';
import { registerAdminUsersRoutes } from '../routes/admin/users.js';
import {
  registerAdminStorageRoutes,
  registerAdminStorageUploadRoute,
} from '../routes/admin/storage.js';
import { registerAdminObservabilityRoutes } from '../routes/admin/observability.js';
import { registerAdminDataToolsRoutes } from '../routes/admin/data-tools.js';
import { registerAdminAuthSettingsRoutes } from '../routes/admin/auth-settings.js';
import { registerAdminIntegrationsSettingsRoutes } from '../routes/admin/integrations-settings.js';
import {
  registerAdminPushAndAccountsRoutes,
  registerAdminUserManagementRoutes,
} from '../routes/admin/management.js';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head']);
const OPENAPI_PATH = resolve(fileURLToPath(new URL('../../openapi.json', import.meta.url).href));

type OpenApiDocLike = {
  paths?: Record<string, Record<string, { operationId?: string }>>;
};

function collectOperations(
  doc: OpenApiDocLike,
  prefix: string,
  excludePrefix?: string,
): Array<{ key: string; operationId: string | undefined }> {
  const entries: Array<{ key: string; operationId: string | undefined }> = [];
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    if (!path.startsWith(prefix)) continue;
    if (excludePrefix && path.startsWith(excludePrefix)) continue;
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

describe('decomposed route domain modules', () => {
  it('exports all domain registrars and shared helpers', () => {
    const authExports = [
      getAuthDomainDb,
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
    const storageExports = [
      createSignedToken,
      validateStorageKey,
      registerStorageUploadRoutes,
      registerStorageMetadataRoutes,
      registerStorageMultipartResumeRoute,
      registerStorageMultipartRoutes,
      registerStorageObjectIoRoutes,
      registerStorageSignedUrlRoutes,
    ];
    const adminExports = [
      getAdminAuthDb,
      registerAdminAuthRoutes,
      registerAdminTablesRoutes,
      registerAdminUsersRoutes,
      registerAdminStorageRoutes,
      registerAdminStorageUploadRoute,
      registerAdminObservabilityRoutes,
      registerAdminDataToolsRoutes,
      registerAdminAuthSettingsRoutes,
      registerAdminIntegrationsSettingsRoutes,
      registerAdminUserManagementRoutes,
      registerAdminPushAndAccountsRoutes,
    ];

    for (const fn of [...authExports, ...oauthExports, ...storageExports, ...adminExports]) {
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

    // /api/auth/admin/* is mounted separately by routes/admin-auth.ts
    expect(collectOperations(generatedDoc, '/api/auth/', '/api/auth/admin/'))
      .toEqual(collectOperations(committedDoc, '/api/auth/', '/api/auth/admin/'));
  });

  it('preserves exact /api/storage/* OpenAPI method, path, and operationId parity', () => {
    const app = new OpenAPIHono<HonoEnv>();
    app.route('/api/storage', storageRoute);

    const generatedDoc = app.getOpenAPIDocument({
      openapi: '3.1.0',
      info: { title: 'test', version: '1.0.0' },
    }) as unknown as OpenApiDocLike;
    const committedDoc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf-8')) as OpenApiDocLike;

    expect(collectOperations(generatedDoc, '/api/storage/'))
      .toEqual(collectOperations(committedDoc, '/api/storage/'));
  });

  it('preserves exact /admin/api/* OpenAPI method, path, and operationId parity', () => {
    const app = new OpenAPIHono<HonoEnv>();
    app.route('/admin/api', adminRoute);

    const generatedDoc = app.getOpenAPIDocument({
      openapi: '3.1.0',
      info: { title: 'test', version: '1.0.0' },
    }) as unknown as OpenApiDocLike;
    const committedDoc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf-8')) as OpenApiDocLike;

    expect(collectOperations(generatedDoc, '/admin/api/'))
      .toEqual(collectOperations(committedDoc, '/admin/api/'));
  });
});
