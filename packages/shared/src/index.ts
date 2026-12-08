export {
  CURRENT_PLUGIN_API_VERSION,
  defineActor,
  defineConfig,
  defineFunction,
  getTableAccess,
  getTableHooks,
  getStorageBucketAccess,
  getStorageHooks,
  getPushAccess,
  getPushHandlers,
  getAuthAccess,
  getAuthHandlers,
  getAuthEnrichHandler,
  getMailHooks,
  getRoomAccess,
  getRoomStateConfig,
  getRoomHooks,
  getRoomHandlers,
  getRoomLifecycleHandlers,
  getRoomActionHandlers,
  getRoomTimerHandlers,
  normalizeFrontendMountPath,
  materializeConfig,
  assertSingleD1ProjectConfig,
  resolveDatabaseTables,
  resolvePluginFunctions,
  resolveCaptchaHostnames,
} from './config.js';
export {
  SYSTEM_MAINTENANCE_CRON,
  SYSTEM_MAINTENANCE_SCHEDULE_ID,
  appFunctionScheduleIdentity,
  extraCronScheduleIdentity,
  getNextAlarm,
  getNextFireTime,
  getPreviousFireTime,
  matchesCron,
  normalizeCronExpression,
  parseCron,
  parseCronField,
  pluginFunctionScheduleIdentity,
} from './cron.js';
export type { CronSchedule, ParsedScheduleFunction } from './cron.js';
export type {
  // ─── Core Config ───
  FlareBaseConfig,
  FrontendConfig,
  // ─── Database-first (§1,) ───
  TableConfig,
  DatabaseConfig,
  TableAccess,
  TableRules,
  TableHandlers,
  TableHooks,
  // ─── Auth Context ───
  AuthContext,
  // ─── Hook Context ───
  HookCtx,
  // ─── Schema ───
  FieldType,
  SchemaField,
  FkReference,
  IndexConfig,
  MigrationConfig,
  // ─── Auth Config ───
  AuthConfig,
  AuthAccess,
  AuthAccessCtx,
  AuthAccessRule,
  AuthHandlers,
  AuthHandlerHooks,
  EmailOtpConfig,
  MagicLinkConfig,
  MfaConfig,
  OAuthProviderCredentialsConfig,
  OidcProviderCredentialsConfig,
  OAuthProvidersConfig,
  PasskeysConfig,
  PasswordPolicyConfig,
  SmsConfig,
  // ─── Email Config ───
  EmailConfig,
  EmailTemplateOverrides,
  EmailSubjectOverrides,
  MailHooks,
  MailHookCtx,
  MailType,
  SmsHooks,
  SmsHookCtx,
  SmsType,
  // ─── Storage (§5) ───
  StorageConfig,
  StorageBucketConfig,
  StorageBucketAccess,
  StorageBucketRules,
  StorageHandlers,
  StorageHooks,
  StorageHookCtx,
  WriteFileMeta,
  R2FileMeta,
  // ─── CORS / Rate Limiting / Analytics ───
  CorsConfig,
  RateLimitingConfig,
  AnalyticsConfig,
  AnalyticsLogsMode,
  // ─── Functions ───
  FunctionsConfig,
  CloudflareConfig,
  FunctionContext,
  FunctionDefinition,
  FunctionServiceKeyContext,
  FunctionAuthMode,
  FunctionRateLimitConfig,
  FunctionSqlProxy,
  FunctionKvProxy,
  AdminAuthContext,
  UpsertExternalIdentityInput,
  D1DatabaseLike,
  D1PreparedStatementLike,
  // ─── Actors ───
  ActorDefinition,
  ActorContext,
  ActorAdminContext,
  ActorAlarmApi,
  ActorAlarmInfo,
  ActorConcurrencyMode,
  FunctionActorProxy,
  FunctionActorStub,
  SqlStorageLike,
  SqlStorageCursorLike,
  DurableObjectStorageLike,
  FunctionTrigger,
  FunctionTriggerType,
  DbTrigger,
  AuthTrigger,
  StorageTrigger,
  ScheduleTrigger,
  HttpTrigger,
  // ─── Plugin ───
  PluginManifest,
  PluginInstance,
  // ─── Service Key ───
  ServiceKeyEntry,
  ServiceKeysConfig,
  ServiceKeyConstraints,
  ScopeString,
  // ─── Captcha ───
  CaptchaConfig,
  // ─── Push ───
  PushConfig,
  PushAccess,
  PushFcmConfig,
  PushHandlers,
  PushHookCtx,
  PushRules,
  PushSendInput,
  PushSendOutput,
  // ─── Database Live ───
  DatabaseLiveConfig,
  // ─── KV / D1 / Vectorize ───
  KvNamespaceConfig,
  KvNamespaceRules,
  VectorizeConfig,
  // ─── Room v2 ───
  RoomConfig,
  RoomAccess,
  RoomRuntimeConfig,
  RoomRuntimeTarget,
  RoomStateConfig,
  RoomHooks,
  RoomMemberHooks,
  RoomStateHooks,
  RoomSignalHooks,
  RoomSessionHooks,
  RoomHandlers,
  RoomLifecycleHandlers,
  RoomCreateHandler,
  RoomJoinHandler,
  RoomLeaveHandler,
  RoomDestroyHandler,
  RoomActionHandlers,
  RoomTimerHandlers,
  RoomSender,
  RoomMemberInfo,
  RoomServerAPI,
  RoomHandlerContext,
  RoomTableProxy,
} from './config.js';

export { FlareBaseError, createErrorResponse, FunctionError, FunctionErrorCode } from './errors.js';
export type { ErrorResponse, FieldError, FunctionErrorCodeType } from './errors.js';

export type { FilterOperator, SortDirection } from './types.js';

export {
  MAX_MANAGED_CRON_UTF8_BYTES,
  MAX_MANAGED_SCHEDULE_TARGET_ID_UTF8_BYTES,
  MAX_MANAGED_SCHEDULE_ENTRIES,
  utf8ByteLength,
  truncateUtf8,
  assertManagedCronWireBound,
  assertManagedScheduleTargetIdWireBound,
} from './schedule-limits.js';

export {
  isR2BucketName, isR2CreationDate, isR2Jurisdiction, r2Management,
  type R2BucketGeneration, type R2BucketTarget, type R2Jurisdiction,
} from './r2-management.js';

export {
  isManagedWorkerName, parseWorkerOwnership, workerManagement, WORKER_OWNERSHIP_FORMAT,
  type WorkerIdentity, type WorkerOwnership,
} from './worker-management.js';

export {
  callTurnstileApi, deleteOwnedTurnstile, matchesTurnstileIdentity, ownedTurnstileIdentity,
  parseTurnstileIdentity, verifyTurnstileWidget, TURNSTILE_OWNERSHIP_FORMAT, type TurnstileIdentity,
} from './turnstile-management.js';

export { isLiveFilterOperator, matchesLiveCondition } from './live-filter.js';
