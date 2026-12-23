/**
 * Auto-generated admin API Core — DO NOT EDIT.
 * Regenerate: npx tsx tools/sdk-codegen/generate.ts
 * Source: openapi.json (1.0.0)
 */

// ─── Interface ─────────────────────────────────────────────────────────────

export interface GeneratedAdminApi {
  /** Get user by ID — GET /api/auth/admin/users/{id} */
  adminAuthGetUser(id: string): Promise<unknown>;
  /** Update user by ID — PATCH /api/auth/admin/users/{id} */
  adminAuthUpdateUser(id: string, body: unknown): Promise<unknown>;
  /** Delete user by ID — DELETE /api/auth/admin/users/{id} */
  adminAuthDeleteUser(id: string): Promise<unknown>;
  /** List users — GET /api/auth/admin/users */
  adminAuthListUsers(query: Record<string, string>): Promise<unknown>;
  /** Create a new user — POST /api/auth/admin/users */
  adminAuthCreateUser(body: unknown): Promise<unknown>;
  /** Delete user MFA — DELETE /api/auth/admin/users/{id}/mfa */
  adminAuthDeleteUserMfa(id: string): Promise<unknown>;
  /** Set custom claims for user — PUT /api/auth/admin/users/{id}/claims */
  adminAuthSetClaims(id: string, body: unknown): Promise<unknown>;
  /** Revoke all sessions for user — POST /api/auth/admin/users/{id}/revoke */
  adminAuthRevokeUserSessions(id: string): Promise<unknown>;
  /** Batch import users — POST /api/auth/admin/users/import */
  adminAuthImportUsers(body: unknown): Promise<unknown>;
  /** Broadcast to a custom Live channel — POST /api/db/broadcast */
  databaseLiveBroadcast(body: unknown): Promise<unknown>;
  /** Execute KV operation — POST /api/kv/{namespace} */
  kvOperation(namespace: string, body: unknown): Promise<unknown>;
  /** Execute Vectorize operation — POST /api/vectorize/{index} */
  vectorizeOperation(index: string, body: unknown): Promise<unknown>;
  /** Send push notification to user — POST /api/push/send */
  pushSend(body: unknown): Promise<unknown>;
  /** Send push to multiple users — POST /api/push/send-many */
  pushSendMany(body: unknown): Promise<unknown>;
  /** Send push to specific token — POST /api/push/send-to-token */
  pushSendToToken(body: unknown): Promise<unknown>;
  /** Send push to topic — POST /api/push/send-to-topic */
  pushSendToTopic(body: unknown): Promise<unknown>;
  /** Broadcast push to all devices — POST /api/push/broadcast */
  pushBroadcast(body: unknown): Promise<unknown>;
  /** Get push notification logs — GET /api/push/logs */
  getPushLogs(query: Record<string, string>): Promise<unknown>;
  /** Get registered push tokens — GET /api/push/tokens */
  getPushTokens(query: Record<string, string>): Promise<unknown>;
  /** Upsert a device token — PUT /api/push/tokens */
  putPushTokens(body: unknown): Promise<unknown>;
  /** Update device metadata — PATCH /api/push/tokens */
  patchPushTokens(body: unknown): Promise<unknown>;
  /** Query request log metrics — GET /api/analytics/query */
  queryAnalytics(query: Record<string, string>): Promise<unknown>;
  /** Query custom events — GET /api/analytics/events */
  queryCustomEvents(query: Record<string, string>): Promise<unknown>;
  /** Check if admin setup is needed — GET /admin/api/setup/status */
  adminSetupStatus(): Promise<unknown>;
  /** Create the first admin account — POST /admin/api/setup */
  adminSetup(body: unknown): Promise<unknown>;
  /** Admin login — POST /admin/api/auth/login */
  adminLogin(body: unknown): Promise<unknown>;
  /** Rotate admin token — POST /admin/api/auth/refresh */
  adminRefresh(body: unknown): Promise<unknown>;
  /** End the current admin session — POST /admin/api/auth/logout */
  adminLogout(body: unknown): Promise<unknown>;
  /** Reset admin password (Service Key required) — POST /admin/api/internal/reset-password */
  adminResetPassword(body: unknown): Promise<unknown>;
  /** List all tables from config — GET /admin/api/data/tables */
  adminListTables(): Promise<unknown>;
  /** List table records with pagination — GET /admin/api/data/tables/{name}/records */
  adminGetTableRecords(name: string, query: Record<string, string>): Promise<unknown>;
  /** Create a table record — POST /admin/api/data/tables/{name}/records */
  adminCreateTableRecord(name: string, body: unknown): Promise<unknown>;
  /** Update a table record — PUT /admin/api/data/tables/{name}/records/{id} */
  adminUpdateTableRecord(name: string, id: string, body: unknown): Promise<unknown>;
  /** Delete a table record — DELETE /admin/api/data/tables/{name}/records/{id} */
  adminDeleteTableRecord(name: string, id: string): Promise<unknown>;
  /** Execute a configured admin menu action — POST /admin/api/data/menu/{menuId}/actions/{actionId} */
  adminExecuteMenuAction(menuId: string, actionId: string, body: unknown): Promise<unknown>;
  /** List users via D1 index — GET /admin/api/data/users */
  adminListUsers(): Promise<unknown>;
  /** Create a new user — POST /admin/api/data/users */
  adminCreateUser(body: unknown): Promise<unknown>;
  /** Fetch a single user by ID — GET /admin/api/data/users/{id} */
  adminGetUser(id: string): Promise<unknown>;
  /** Update user status or role — PUT /admin/api/data/users/{id} */
  adminUpdateUser(id: string, body: unknown): Promise<unknown>;
  /** Delete a user completely — DELETE /admin/api/data/users/{id} */
  adminDeleteUser(id: string): Promise<unknown>;
  /** Fetch user profile with cache — GET /admin/api/data/users/{id}/profile */
  adminGetUserProfile(id: string): Promise<unknown>;
  /** Revoke all user sessions — DELETE /admin/api/data/users/{id}/sessions */
  adminDeleteUserSessions(id: string): Promise<unknown>;
  /** Cleanup anonymous user index — POST /admin/api/data/cleanup-anon */
  adminCleanupAnon(): Promise<unknown>;
  /** List configured storage buckets — GET /admin/api/data/storage/buckets */
  adminListBuckets(): Promise<unknown>;
  /** List objects in a storage bucket — GET /admin/api/data/storage/buckets/{name}/objects */
  adminListBucketObjects(name: string): Promise<unknown>;
  /** Get a storage object content — GET /admin/api/data/storage/buckets/{name}/objects/{key} */
  adminGetBucketObject(name: string, key: string): Promise<unknown>;
  /** Delete a storage object — DELETE /admin/api/data/storage/buckets/{name}/objects/{key} */
  adminDeleteBucketObject(name: string, key: string): Promise<unknown>;
  /** Get bucket statistics (total objects and size) — GET /admin/api/data/storage/buckets/{name}/stats */
  adminGetBucketStats(name: string): Promise<unknown>;
  /** Create a signed download URL for a storage object — POST /admin/api/data/storage/buckets/{name}/signed-url */
  adminCreateSignedUrl(name: string, body: unknown): Promise<unknown>;
  /** Get full schema structure from config — GET /admin/api/data/schema */
  adminGetSchema(): Promise<unknown>;
  /** Get request logs — GET /admin/api/data/logs */
  adminGetLogs(): Promise<unknown>;
  /** Get live monitoring stats — GET /admin/api/data/monitoring */
  adminGetMonitoring(): Promise<unknown>;
  /** Get analytics dashboard data — GET /admin/api/data/analytics */
  adminGetAnalytics(query: Record<string, string>): Promise<unknown>;
  /** Query analytics events for admin dashboard — GET /admin/api/data/analytics/events */
  adminGetAnalyticsEvents(): Promise<unknown>;
  /** Get project overview for dashboard home — GET /admin/api/data/overview */
  adminGetOverview(query: Record<string, string>): Promise<unknown>;
  /** Batch import records into a table — POST /admin/api/data/tables/{name}/import */
  adminImportTable(name: string, body: unknown): Promise<unknown>;
  /** Evaluate access rules with simulated auth context — POST /admin/api/data/rules-test */
  adminRulesTest(body: unknown): Promise<unknown>;
  /** List registered functions from config — GET /admin/api/data/functions */
  adminListFunctions(): Promise<unknown>;
  /** Get environment and config overview — GET /admin/api/data/config-info */
  adminGetConfigInfo(): Promise<unknown>;
  /** Get recent request logs with filtering — GET /admin/api/data/logs/recent */
  adminGetRecentLogs(): Promise<unknown>;
  /** Get auth and provider settings — GET /admin/api/data/auth/settings */
  adminGetAuthSettings(): Promise<unknown>;
  /** Update runtime auth settings — PUT /admin/api/data/auth/settings */
  adminUpdateAuthSettings(body: unknown): Promise<unknown>;
  /** Reset runtime auth settings to config defaults — DELETE /admin/api/data/auth/settings */
  adminResetAuthSettings(): Promise<unknown>;
  /** Get email template and subject config — GET /admin/api/data/email/templates */
  adminGetEmailTemplates(): Promise<unknown>;
  /** Update runtime email templates — PUT /admin/api/data/email/templates */
  adminUpdateEmailTemplates(body: unknown): Promise<unknown>;
  /** Reset runtime email templates to config defaults — DELETE /admin/api/data/email/templates */
  adminResetEmailTemplates(): Promise<unknown>;
  /** Get runtime integration settings (email, push, sms, captcha) — GET /admin/api/data/settings/integrations */
  adminGetIntegrationsSettings(): Promise<unknown>;
  /** Update runtime integration settings — PUT /admin/api/data/settings/integrations */
  adminUpdateIntegrationsSettings(body: unknown): Promise<unknown>;
  /** Reset runtime integration settings to defaults — DELETE /admin/api/data/settings/integrations */
  adminResetIntegrationsSettings(query: Record<string, string>): Promise<unknown>;
  /** Disable MFA for a user — DELETE /admin/api/data/users/{id}/mfa */
  adminDeleteUserMfa(id: string): Promise<unknown>;
  /** Send password reset email for a user — POST /admin/api/data/users/{id}/send-password-reset */
  adminSendPasswordReset(id: string): Promise<unknown>;
  /** Upload file to R2 storage — POST /admin/api/data/storage/buckets/{name}/upload */
  adminUploadFile(name: string, body: unknown): Promise<unknown>;
  /** List push tokens for a user — GET /admin/api/data/push/tokens */
  adminGetPushTokens(): Promise<unknown>;
  /** Get push notification logs — GET /admin/api/data/push/logs */
  adminGetPushLogs(): Promise<unknown>;
  /** Test send push notification — POST /admin/api/data/push/test-send */
  adminTestPushSend(body: unknown): Promise<unknown>;
  /** List admin accounts — GET /admin/api/data/admins */
  adminListAdmins(): Promise<unknown>;
  /** Create an admin account — POST /admin/api/data/admins */
  adminCreateAdmin(body: unknown): Promise<unknown>;
  /** Delete an admin account — DELETE /admin/api/data/admins/{id} */
  adminDeleteAdmin(id: string): Promise<unknown>;
  /** Change admin password — PUT /admin/api/data/admins/{id}/password */
  adminChangePassword(id: string, body: unknown): Promise<unknown>;
}

// ─── Implementation ────────────────────────────────────────────────────────

export interface HttpTransport {
  request<T>(method: string, path: string, options?: {
    query?: Record<string, string>;
    body?: unknown;
  }): Promise<T>;
}

export class DefaultAdminApi implements GeneratedAdminApi {
  constructor(private readonly transport: HttpTransport) {}

  async adminAuthGetUser(id: string): Promise<unknown> {
    return this.transport.request('GET', `/api/auth/admin/users/${encodeURIComponent(id)}`);
  }

  async adminAuthUpdateUser(id: string, body: unknown): Promise<unknown> {
    return this.transport.request('PATCH', `/api/auth/admin/users/${encodeURIComponent(id)}`, { body });
  }

  async adminAuthDeleteUser(id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/api/auth/admin/users/${encodeURIComponent(id)}`);
  }

  async adminAuthListUsers(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/api/auth/admin/users', { query });
  }

  async adminAuthCreateUser(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/auth/admin/users', { body });
  }

  async adminAuthDeleteUserMfa(id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/api/auth/admin/users/${encodeURIComponent(id)}/mfa`);
  }

  async adminAuthSetClaims(id: string, body: unknown): Promise<unknown> {
    return this.transport.request('PUT', `/api/auth/admin/users/${encodeURIComponent(id)}/claims`, { body });
  }

  async adminAuthRevokeUserSessions(id: string): Promise<unknown> {
    return this.transport.request('POST', `/api/auth/admin/users/${encodeURIComponent(id)}/revoke`);
  }

  async adminAuthImportUsers(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/auth/admin/users/import', { body });
  }

  async databaseLiveBroadcast(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/db/broadcast', { body });
  }

  async kvOperation(namespace: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/api/kv/${encodeURIComponent(namespace)}`, { body });
  }

  async vectorizeOperation(index: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/api/vectorize/${encodeURIComponent(index)}`, { body });
  }

  async pushSend(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/push/send', { body });
  }

  async pushSendMany(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/push/send-many', { body });
  }

  async pushSendToToken(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/push/send-to-token', { body });
  }

  async pushSendToTopic(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/push/send-to-topic', { body });
  }

  async pushBroadcast(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/api/push/broadcast', { body });
  }

  async getPushLogs(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/api/push/logs', { query });
  }

  async getPushTokens(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/api/push/tokens', { query });
  }

  async putPushTokens(body: unknown): Promise<unknown> {
    return this.transport.request('PUT', '/api/push/tokens', { body });
  }

  async patchPushTokens(body: unknown): Promise<unknown> {
    return this.transport.request('PATCH', '/api/push/tokens', { body });
  }

  async queryAnalytics(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/api/analytics/query', { query });
  }

  async queryCustomEvents(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/api/analytics/events', { query });
  }

  async adminSetupStatus(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/setup/status');
  }

  async adminSetup(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/setup', { body });
  }

  async adminLogin(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/auth/login', { body });
  }

  async adminRefresh(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/auth/refresh', { body });
  }

  async adminLogout(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/auth/logout', { body });
  }

  async adminResetPassword(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/internal/reset-password', { body });
  }

  async adminListTables(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/tables');
  }

  async adminGetTableRecords(name: string, query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', `/admin/api/data/tables/${encodeURIComponent(name)}/records`, { query });
  }

  async adminCreateTableRecord(name: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/admin/api/data/tables/${encodeURIComponent(name)}/records`, { body });
  }

  async adminUpdateTableRecord(name: string, id: string, body: unknown): Promise<unknown> {
    return this.transport.request('PUT', `/admin/api/data/tables/${encodeURIComponent(name)}/records/${encodeURIComponent(id)}`, { body });
  }

  async adminDeleteTableRecord(name: string, id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/admin/api/data/tables/${encodeURIComponent(name)}/records/${encodeURIComponent(id)}`);
  }

  async adminExecuteMenuAction(menuId: string, actionId: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/admin/api/data/menu/${encodeURIComponent(menuId)}/actions/${encodeURIComponent(actionId)}`, { body });
  }

  async adminListUsers(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/users');
  }

  async adminCreateUser(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/data/users', { body });
  }

  async adminGetUser(id: string): Promise<unknown> {
    return this.transport.request('GET', `/admin/api/data/users/${encodeURIComponent(id)}`);
  }

  async adminUpdateUser(id: string, body: unknown): Promise<unknown> {
    return this.transport.request('PUT', `/admin/api/data/users/${encodeURIComponent(id)}`, { body });
  }

  async adminDeleteUser(id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/admin/api/data/users/${encodeURIComponent(id)}`);
  }

  async adminGetUserProfile(id: string): Promise<unknown> {
    return this.transport.request('GET', `/admin/api/data/users/${encodeURIComponent(id)}/profile`);
  }

  async adminDeleteUserSessions(id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/admin/api/data/users/${encodeURIComponent(id)}/sessions`);
  }

  async adminCleanupAnon(): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/data/cleanup-anon');
  }

  async adminListBuckets(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/storage/buckets');
  }

  async adminListBucketObjects(name: string): Promise<unknown> {
    return this.transport.request('GET', `/admin/api/data/storage/buckets/${encodeURIComponent(name)}/objects`);
  }

  async adminGetBucketObject(name: string, key: string): Promise<unknown> {
    return this.transport.request('GET', `/admin/api/data/storage/buckets/${encodeURIComponent(name)}/objects/${key.split('/').map(encodeURIComponent).join('/')}`);
  }

  async adminDeleteBucketObject(name: string, key: string): Promise<unknown> {
    return this.transport.request('DELETE', `/admin/api/data/storage/buckets/${encodeURIComponent(name)}/objects/${key.split('/').map(encodeURIComponent).join('/')}`);
  }

  async adminGetBucketStats(name: string): Promise<unknown> {
    return this.transport.request('GET', `/admin/api/data/storage/buckets/${encodeURIComponent(name)}/stats`);
  }

  async adminCreateSignedUrl(name: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/admin/api/data/storage/buckets/${encodeURIComponent(name)}/signed-url`, { body });
  }

  async adminGetSchema(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/schema');
  }

  async adminGetLogs(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/logs');
  }

  async adminGetMonitoring(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/monitoring');
  }

  async adminGetAnalytics(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/analytics', { query });
  }

  async adminGetAnalyticsEvents(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/analytics/events');
  }

  async adminGetOverview(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/overview', { query });
  }

  async adminImportTable(name: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/admin/api/data/tables/${encodeURIComponent(name)}/import`, { body });
  }

  async adminRulesTest(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/data/rules-test', { body });
  }

  async adminListFunctions(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/functions');
  }

  async adminGetConfigInfo(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/config-info');
  }

  async adminGetRecentLogs(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/logs/recent');
  }

  async adminGetAuthSettings(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/auth/settings');
  }

  async adminUpdateAuthSettings(body: unknown): Promise<unknown> {
    return this.transport.request('PUT', '/admin/api/data/auth/settings', { body });
  }

  async adminResetAuthSettings(): Promise<unknown> {
    return this.transport.request('DELETE', '/admin/api/data/auth/settings');
  }

  async adminGetEmailTemplates(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/email/templates');
  }

  async adminUpdateEmailTemplates(body: unknown): Promise<unknown> {
    return this.transport.request('PUT', '/admin/api/data/email/templates', { body });
  }

  async adminResetEmailTemplates(): Promise<unknown> {
    return this.transport.request('DELETE', '/admin/api/data/email/templates');
  }

  async adminGetIntegrationsSettings(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/settings/integrations');
  }

  async adminUpdateIntegrationsSettings(body: unknown): Promise<unknown> {
    return this.transport.request('PUT', '/admin/api/data/settings/integrations', { body });
  }

  async adminResetIntegrationsSettings(query: Record<string, string>): Promise<unknown> {
    return this.transport.request('DELETE', '/admin/api/data/settings/integrations', { query });
  }

  async adminDeleteUserMfa(id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/admin/api/data/users/${encodeURIComponent(id)}/mfa`);
  }

  async adminSendPasswordReset(id: string): Promise<unknown> {
    return this.transport.request('POST', `/admin/api/data/users/${encodeURIComponent(id)}/send-password-reset`);
  }

  async adminUploadFile(name: string, body: unknown): Promise<unknown> {
    return this.transport.request('POST', `/admin/api/data/storage/buckets/${encodeURIComponent(name)}/upload`, { body });
  }

  async adminGetPushTokens(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/push/tokens');
  }

  async adminGetPushLogs(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/push/logs');
  }

  async adminTestPushSend(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/data/push/test-send', { body });
  }

  async adminListAdmins(): Promise<unknown> {
    return this.transport.request('GET', '/admin/api/data/admins');
  }

  async adminCreateAdmin(body: unknown): Promise<unknown> {
    return this.transport.request('POST', '/admin/api/data/admins', { body });
  }

  async adminDeleteAdmin(id: string): Promise<unknown> {
    return this.transport.request('DELETE', `/admin/api/data/admins/${encodeURIComponent(id)}`);
  }

  async adminChangePassword(id: string, body: unknown): Promise<unknown> {
    return this.transport.request('PUT', `/admin/api/data/admins/${encodeURIComponent(id)}/password`, { body });
  }

}
