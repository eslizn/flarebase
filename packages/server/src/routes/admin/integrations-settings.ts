import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import { FlareBaseError } from '@flarebase/shared';
import { parseBaseConfig, parseConfig } from '../../lib/runtime-config.js';
import {
  deleteRuntimeSettings,
  getCachedRuntimeSettings,
  hydrateRuntimeSettings,
  saveRuntimeSetting,
  type RuntimeCaptchaSettingsData,
  type RuntimeEmailProviderSettingsData,
  type RuntimeEmailTemplatesSettingsData,
  type RuntimePushSettingsData,
  type RuntimeSmsSettingsData,
} from '../../lib/runtime-settings.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { clearFcmAccessTokenCache } from '../../lib/cloudflare/push-provider.js';
import { normalizeCaptchaHostnameInput, normalizeNullableStringField } from './shared.js';

const EMAIL_TEMPLATE_TYPES = [
  'verification',
  'passwordReset',
  'magicLink',
  'emailOtp',
  'emailChange',
] as const;

type EmailTemplateType = (typeof EMAIL_TEMPLATE_TYPES)[number];

export function registerAdminIntegrationsSettingsRoutes(api: RelaxedInstance<HonoEnv>): void {
  // ─── Email Templates API ───

  function buildEmailTemplatesResponse(env: Env) {
    const config = parseConfig(env);
    const snapshot = getCachedRuntimeSettings(env);
    const emailConfig = config.email;
    return {
      source: snapshot?.emailTemplates ? ('runtime' as const) : ('config' as const),
      appName: emailConfig?.appName || 'FlareBase',
      defaultLocale: emailConfig?.defaultLocale || 'en',
      configured: Boolean(emailConfig?.provider),
      subjects: {
        verification: emailConfig?.subjects?.verification || null,
        passwordReset: emailConfig?.subjects?.passwordReset || null,
        magicLink: emailConfig?.subjects?.magicLink || null,
        emailOtp: emailConfig?.subjects?.emailOtp || null,
        emailChange: emailConfig?.subjects?.emailChange || null,
      },
      templates: {
        verification: emailConfig?.templates?.verification || null,
        passwordReset: emailConfig?.templates?.passwordReset || null,
        magicLink: emailConfig?.templates?.magicLink || null,
        emailOtp: emailConfig?.templates?.emailOtp || null,
        emailChange: emailConfig?.templates?.emailChange || null,
      },
    };
  }

  // GET /admin/api/data/email/templates — read email template/subject config
  const adminGetEmailTemplates = createRoute({
    operationId: 'adminGetEmailTemplates',
    method: 'get',
    path: '/email/templates',
    tags: ['admin'],
    summary: 'Get email template and subject config',
    responses: {
      200: { description: 'Email template config', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetEmailTemplates, (c) => {
    try {
      return c.json(buildEmailTemplatesResponse(c.env));
    } catch {
      return c.json({
        source: 'config' as const,
        appName: 'FlareBase',
        defaultLocale: 'en',
        configured: false,
        subjects: { verification: null, passwordReset: null, magicLink: null, emailOtp: null, emailChange: null },
        templates: { verification: null, passwordReset: null, magicLink: null, emailOtp: null, emailChange: null },
      });
    }
  });

  const safeLocaleSchema = z.string()
    .regex(/^[A-Za-z0-9_-]{2,16}$/)
    .refine((v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype', 'Invalid locale key.');

  const emailTemplatesUpdateSchema = z.strictObject({
    type: z.enum(EMAIL_TEMPLATE_TYPES).optional(),
    locale: safeLocaleSchema.optional(),
    subject: z.string().nullable().optional(),
    template: z.string().nullable().optional(),
    appName: z.string().nullable().optional(),
    defaultLocale: safeLocaleSchema.nullable().optional(),
    verifyUrl: z.string().nullable().optional(),
    resetUrl: z.string().nullable().optional(),
    magicLinkUrl: z.string().nullable().optional(),
    emailChangeUrl: z.string().nullable().optional(),
  });

  type EmailTemplatesUpdateInput = z.infer<typeof emailTemplatesUpdateSchema>;

  function mergeLocalizedTemplateOverride(
    existing: string | Record<string, string> | null | undefined,
    locale: string,
    nextValue: string | null,
  ): string | Record<string, string> | null {
    if (locale === 'en' && (typeof existing === 'string' || existing === undefined || existing === null)) {
      return nextValue;
    }
    const map: Record<string, string> = typeof existing === 'object' && existing !== null
      ? { ...existing }
      : typeof existing === 'string'
        ? { en: existing }
        : {};
    if (nextValue === null) {
      delete map[locale];
      return Object.keys(map).length === 0 ? null : map;
    }
    map[locale] = nextValue;
    return map;
  }

  // PUT /admin/api/data/email/templates — save runtime email template overrides to D1
  const adminUpdateEmailTemplates = createRoute({
    operationId: 'adminUpdateEmailTemplates',
    method: 'put',
    path: '/email/templates',
    tags: ['admin'],
    summary: 'Update runtime email templates',
    request: {
      body: {
        content: { 'application/json': { schema: emailTemplatesUpdateSchema } },
        required: true,
      },
    },
    responses: {
      200: { description: 'Updated email templates', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminUpdateEmailTemplates, async (c) => {
    const body = await c.req.json<EmailTemplatesUpdateInput>();
    const baseConfig = parseBaseConfig(c.env);
    const snapshot = await hydrateRuntimeSettings(c.env, { force: true });
    const prevTpl: RuntimeEmailTemplatesSettingsData = snapshot?.emailTemplates
      ? {
          ...snapshot.emailTemplates,
          subjects: snapshot.emailTemplates.subjects ? { ...snapshot.emailTemplates.subjects } : undefined,
          templates: snapshot.emailTemplates.templates ? { ...snapshot.emailTemplates.templates } : undefined,
        }
      : {};

    const normalizeEmailUrl = (value: string | null, field: string): string | null => {
      const normalized = normalizeNullableStringField(value);
      if (!normalized) return null;
      const hasCtrl = [...normalized].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f);
      if (hasCtrl || normalized.includes('\\')) {
        throw new FlareBaseError(400, `${field} contains disallowed characters.`, undefined, 'validation-failed');
      }
      if (normalized.startsWith('/')) {
        if (normalized.startsWith('//')) {
          throw new FlareBaseError(400, `${field} must not use protocol-relative URLs.`, undefined, 'validation-failed');
        }
        return normalized;
      }
      try {
        const parsed = new URL(normalized);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          return normalized;
        }
      } catch {
        // fall through
      }
      throw new FlareBaseError(400, `${field} must be a relative '/' path or an http(s) URL.`, undefined, 'validation-failed');
    };

    if (body.appName !== undefined) prevTpl.appName = normalizeNullableStringField(body.appName) ?? null;
    if (body.defaultLocale !== undefined) {
      prevTpl.defaultLocale = normalizeNullableStringField(body.defaultLocale) ?? null;
    }
    if (body.verifyUrl !== undefined) prevTpl.verifyUrl = normalizeEmailUrl(body.verifyUrl, 'verifyUrl');
    if (body.resetUrl !== undefined) prevTpl.resetUrl = normalizeEmailUrl(body.resetUrl, 'resetUrl');
    if (body.magicLinkUrl !== undefined) {
      prevTpl.magicLinkUrl = normalizeEmailUrl(body.magicLinkUrl, 'magicLinkUrl');
    }
    if (body.emailChangeUrl !== undefined) {
      prevTpl.emailChangeUrl = normalizeEmailUrl(body.emailChangeUrl, 'emailChangeUrl');
    }

    if (body.type) {
      const type: EmailTemplateType = body.type;
      const locale = body.locale?.trim() || 'en';
      if (body.subject !== undefined) {
        const nextSubjects = { ...(prevTpl.subjects ?? {}) };
        const existingSubject = Object.hasOwn(nextSubjects, type)
          ? nextSubjects[type]
          : baseConfig.email?.subjects?.[type];
        const nextSubjectVal = body.subject === null ? null : body.subject;
        nextSubjects[type] = mergeLocalizedTemplateOverride(existingSubject, locale, nextSubjectVal);
        prevTpl.subjects = nextSubjects;
      }
      if (body.template !== undefined) {
        const nextTemplates = { ...(prevTpl.templates ?? {}) };
        const existingTemplate = Object.hasOwn(nextTemplates, type)
          ? nextTemplates[type]
          : baseConfig.email?.templates?.[type];
        const nextTemplateVal = body.template === null ? null : body.template;
        nextTemplates[type] = mergeLocalizedTemplateOverride(existingTemplate, locale, nextTemplateVal);
        prevTpl.templates = nextTemplates;
      }
    }

    await saveRuntimeSetting(c.env, 'email.templates', prevTpl, false);
    return c.json(buildEmailTemplatesResponse(c.env));
  });

  // DELETE /admin/api/data/email/templates — reset runtime email templates to config defaults
  const adminResetEmailTemplates = createRoute({
    operationId: 'adminResetEmailTemplates',
    method: 'delete',
    path: '/email/templates',
    tags: ['admin'],
    summary: 'Reset runtime email templates to config defaults',
    responses: {
      200: { description: 'Reset email templates', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminResetEmailTemplates, async (c) => {
    await deleteRuntimeSettings(c.env, ['email.templates']);
    return c.json({ ok: true, ...buildEmailTemplatesResponse(c.env) });
  });

  // ─── Runtime Integrations Settings API (Email, Push, SMS, Captcha) ───

  function buildIntegrationsResponse(env: Env) {
    const effectiveConfig = parseConfig(env);
    const baseConfig = parseBaseConfig(env);
    const snapshot = getCachedRuntimeSettings(env);

    // Email
    const emailRt = snapshot?.emailProvider;
    const emailSource: 'runtime' | 'config' | 'env' | 'none' = emailRt
      ? 'runtime'
      : baseConfig.email?.provider
        ? 'config'
        : (env.FLAREBASE_EMAIL_API_URL || env.FLAREBASE_EMAIL_CLOUDFLARE_API_TOKEN || env.FLAREBASE_EMAIL_CLOUDFLARE_ACCOUNT_ID)
          ? 'env'
          : 'none';
    const emailCfg = effectiveConfig.email;
    const effectiveEmailApiKey = emailCfg?.apiKey
      ?? env.FLAREBASE_EMAIL_API_KEY
      ?? env.FLAREBASE_EMAIL_CLOUDFLARE_API_TOKEN;

    // Push
    const pushRt = snapshot?.push?.fcm;
    const pushSource: 'runtime' | 'config' | 'env' | 'none' = pushRt
      ? 'runtime'
      : baseConfig.push?.fcm
        ? 'config'
        : env.PUSH_FCM_SERVICE_ACCOUNT
          ? 'env'
          : 'none';
    const pushCfg = effectiveConfig.push?.fcm;
    const hasPushServiceAccount = Boolean(
      pushRt?.serviceAccount
      || env.PUSH_FCM_SERVICE_ACCOUNT
      || pushCfg?.serviceAccount,
    );

    // SMS
    const smsRt = snapshot?.sms;
    const smsSource: 'runtime' | 'config' | 'env' | 'none' = smsRt
      ? 'runtime'
      : baseConfig.sms?.provider
        ? 'config'
        : env.FLAREBASE_SMS_API_URL
          ? 'env'
          : 'none';
    const smsCfg = effectiveConfig.sms;

    // Captcha
    const captchaRt = snapshot?.captcha;
    const captchaSource: 'runtime' | 'config' | 'env' | 'none' = captchaRt
      ? 'runtime'
      : baseConfig.captcha
        ? 'config'
        : (env.CAPTCHA_SITE_KEY || env.TURNSTILE_SECRET || env.CAPTCHA_HOSTNAMES)
          ? 'env'
          : 'none';
    const baseOrMergedCaptcha = typeof effectiveConfig.captcha === 'object' && effectiveConfig.captcha !== null
      ? effectiveConfig.captcha
      : undefined;
    const captchaEnabled = captchaRt?.enabled !== undefined
      ? captchaRt.enabled
      : Boolean(effectiveConfig.captcha);
    const captchaSiteKey = captchaRt?.siteKey
      ?? env.CAPTCHA_SITE_KEY
      ?? baseOrMergedCaptcha?.siteKey
      ?? null;
    const captchaHostnames = captchaRt?.hostnames
      ?? baseOrMergedCaptcha?.hostnames
      ?? (env.CAPTCHA_HOSTNAMES ? env.CAPTCHA_HOSTNAMES.split(',').map((h) => h.trim()).filter(Boolean) : []);
    const captchaTimeout = captchaRt?.siteverifyTimeout
      ?? baseOrMergedCaptcha?.siteverifyTimeout
      ?? null;
    const hasCaptchaSecret = Boolean(
      captchaRt?.secretKey
      || env.TURNSTILE_SECRET
      || (effectiveConfig.release !== true && baseOrMergedCaptcha?.secretKey),
    );

    return {
      email: {
        source: emailSource,
        provider: emailCfg?.provider ?? null,
        from: emailCfg?.from ?? null,
        appName: emailCfg?.appName ?? null,
        domain: emailCfg?.domain ?? null,
        region: emailCfg?.region ?? null,
        accountId: emailCfg?.accountId ?? env.FLAREBASE_EMAIL_CLOUDFLARE_ACCOUNT_ID ?? null,
        binding: emailCfg?.binding ?? env.FLAREBASE_EMAIL_CLOUDFLARE_BINDING ?? null,
        hasApiKey: Boolean(effectiveEmailApiKey),
      },
      push: {
        source: pushSource,
        fcm: {
          projectId: pushCfg?.projectId ?? null,
          hasServiceAccount: hasPushServiceAccount,
        },
      },
      sms: {
        source: smsSource,
        provider: smsCfg?.provider ?? null,
        from: smsCfg?.from ?? null,
        hasAccountSid: Boolean(smsCfg?.accountSid),
        hasAuthToken: Boolean(smsCfg?.authToken),
        hasApiKey: Boolean(smsCfg?.apiKey),
        hasApiSecret: Boolean(smsCfg?.apiSecret),
      },
      captcha: {
        source: captchaSource,
        enabled: captchaEnabled,
        siteKey: captchaSiteKey,
        hostnames: captchaHostnames,
        siteverifyTimeout: captchaTimeout,
        hasSecretKey: hasCaptchaSecret,
      },
    };
  }

  // GET /admin/api/data/settings/integrations — read masked integration settings
  const adminGetIntegrationsSettings = createRoute({
    operationId: 'adminGetIntegrationsSettings',
    method: 'get',
    path: '/settings/integrations',
    tags: ['admin'],
    summary: 'Get runtime integration settings (email, push, sms, captcha)',
    responses: {
      200: { description: 'Integration settings', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetIntegrationsSettings, (c) => {
    return c.json(buildIntegrationsResponse(c.env));
  });

  const integrationsUpdateSchema = z.strictObject({
    email: z.strictObject({
      provider: z.enum(['resend', 'sendgrid', 'mailgun', 'ses', 'cloudflare']).nullable().optional(),
      from: z.string().nullable().optional(),
      appName: z.string().nullable().optional(),
      apiKey: z.string().nullable().optional(),
      domain: z.string().nullable().optional(),
      region: z.string().nullable().optional(),
      accountId: z.string().nullable().optional(),
      binding: z.string().nullable().optional(),
    }).optional(),
    push: z.strictObject({
      fcm: z.strictObject({
        projectId: z.string().nullable().optional(),
        serviceAccount: z.string().nullable().optional(),
      }).optional(),
    }).optional(),
    sms: z.strictObject({
      provider: z.enum(['twilio', 'messagebird', 'vonage']).nullable().optional(),
      from: z.string().nullable().optional(),
      accountSid: z.string().nullable().optional(),
      authToken: z.string().nullable().optional(),
      apiKey: z.string().nullable().optional(),
      apiSecret: z.string().nullable().optional(),
    }).optional(),
    captcha: z.strictObject({
      enabled: z.boolean().optional(),
      siteKey: z.string().nullable().optional(),
      secretKey: z.string().nullable().optional(),
      hostnames: z.array(z.string()).max(10).optional(),
      siteverifyTimeout: z.number().int().min(250).max(30_000).nullable().optional(),
    }).optional(),
  });

  type IntegrationsUpdateInput = z.infer<typeof integrationsUpdateSchema>;

  // PUT /admin/api/data/settings/integrations — update encrypted integration settings in D1
  const adminUpdateIntegrationsSettings = createRoute({
    operationId: 'adminUpdateIntegrationsSettings',
    method: 'put',
    path: '/settings/integrations',
    tags: ['admin'],
    summary: 'Update runtime integration settings',
    request: {
      body: {
        content: { 'application/json': { schema: integrationsUpdateSchema } },
        required: true,
      },
    },
    responses: {
      200: { description: 'Updated integration settings', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Validation error', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminUpdateIntegrationsSettings, async (c) => {
    const body = await c.req.json<IntegrationsUpdateInput>();
    const effectiveConfig = parseConfig(c.env);
    const snapshot = await hydrateRuntimeSettings(c.env, { force: true });

    let nextEmailProvider: RuntimeEmailProviderSettingsData | null = null;
    if (body.email) {
      const prev = snapshot?.emailProvider ?? {};
      const next: RuntimeEmailProviderSettingsData = { ...prev };
      if (body.email.provider !== undefined) next.provider = body.email.provider;
      if (body.email.from !== undefined) next.from = normalizeNullableStringField(body.email.from) ?? null;
      if (body.email.appName !== undefined) next.appName = normalizeNullableStringField(body.email.appName) ?? null;
      if (body.email.apiKey !== undefined) next.apiKey = normalizeNullableStringField(body.email.apiKey) ?? null;
      if (body.email.domain !== undefined) next.domain = normalizeNullableStringField(body.email.domain) ?? null;
      if (body.email.region !== undefined) next.region = normalizeNullableStringField(body.email.region) ?? null;
      if (body.email.accountId !== undefined) next.accountId = normalizeNullableStringField(body.email.accountId) ?? null;
      if (body.email.binding !== undefined) next.binding = normalizeNullableStringField(body.email.binding) ?? null;

      const effectiveProvider = Object.hasOwn(next, 'provider') ? next.provider : effectiveConfig.email?.provider;
      const effectiveFrom = Object.hasOwn(next, 'from') ? next.from : effectiveConfig.email?.from;
      const effectiveApiKey = Object.hasOwn(next, 'apiKey') ? next.apiKey : effectiveConfig.email?.apiKey;
      const effectiveDomain = Object.hasOwn(next, 'domain') ? next.domain : effectiveConfig.email?.domain;
      const effectiveRegion = Object.hasOwn(next, 'region') ? next.region : effectiveConfig.email?.region;

      if (effectiveProvider) {
        if (!effectiveFrom?.trim()) {
          throw new FlareBaseError(400, 'Email provider requires a "from" sender address.', undefined, 'validation-failed');
        }
        if (effectiveProvider !== 'cloudflare' && !effectiveApiKey?.trim()) {
          throw new FlareBaseError(400, `Email provider '${effectiveProvider}' requires an API key.`, undefined, 'validation-failed');
        }
        if (effectiveProvider === 'mailgun' && !effectiveDomain?.trim()) {
          throw new FlareBaseError(400, 'Mailgun email provider requires a domain.', undefined, 'validation-failed');
        }
        if (effectiveProvider === 'ses' && !effectiveRegion?.trim()) {
          throw new FlareBaseError(400, 'SES email provider requires a region.', undefined, 'validation-failed');
        }
      }
      nextEmailProvider = next;
    }

    let nextPush: RuntimePushSettingsData | null = null;
    if (body.push?.fcm) {
      const prev = snapshot?.push?.fcm ?? {};
      const nextFcm: NonNullable<RuntimePushSettingsData['fcm']> = { ...prev };
      if (body.push.fcm.projectId !== undefined) {
        nextFcm.projectId = normalizeNullableStringField(body.push.fcm.projectId) ?? null;
      }
      if (body.push.fcm.serviceAccount !== undefined) {
        const normalizedSa = normalizeNullableStringField(body.push.fcm.serviceAccount) ?? null;
        if (normalizedSa !== null) {
          let parsedSa: unknown;
          try {
            parsedSa = JSON.parse(normalizedSa);
          } catch {
            throw new FlareBaseError(400, 'FCM service account must be valid JSON.', undefined, 'validation-failed');
          }
          const saObj = parsedSa as Record<string, unknown> | null;
          if (
            !saObj
            || typeof saObj !== 'object'
            || Array.isArray(saObj)
            || typeof saObj.client_email !== 'string'
            || !saObj.client_email.trim()
            || typeof saObj.private_key !== 'string'
            || !saObj.private_key.trim()
          ) {
            throw new FlareBaseError(
              400,
              'FCM service account JSON must include non-empty client_email and private_key strings.',
              undefined,
              'validation-failed',
            );
          }
        }
        nextFcm.serviceAccount = normalizedSa;
      }
      nextPush = { fcm: nextFcm };
    }

    let nextSms: RuntimeSmsSettingsData | null = null;
    if (body.sms) {
      const prev = snapshot?.sms ?? {};
      const next: RuntimeSmsSettingsData = { ...prev };
      if (body.sms.provider !== undefined) next.provider = body.sms.provider;
      if (body.sms.from !== undefined) next.from = normalizeNullableStringField(body.sms.from) ?? null;
      if (body.sms.accountSid !== undefined) next.accountSid = normalizeNullableStringField(body.sms.accountSid) ?? null;
      if (body.sms.authToken !== undefined) next.authToken = normalizeNullableStringField(body.sms.authToken) ?? null;
      if (body.sms.apiKey !== undefined) next.apiKey = normalizeNullableStringField(body.sms.apiKey) ?? null;
      if (body.sms.apiSecret !== undefined) next.apiSecret = normalizeNullableStringField(body.sms.apiSecret) ?? null;

      const effectiveProvider = Object.hasOwn(next, 'provider') ? next.provider : effectiveConfig.sms?.provider;
      const effectiveFrom = Object.hasOwn(next, 'from') ? next.from : effectiveConfig.sms?.from;
      const effectiveSid = Object.hasOwn(next, 'accountSid') ? next.accountSid : effectiveConfig.sms?.accountSid;
      const effectiveToken = Object.hasOwn(next, 'authToken') ? next.authToken : effectiveConfig.sms?.authToken;
      const effectiveApiKey = Object.hasOwn(next, 'apiKey') ? next.apiKey : effectiveConfig.sms?.apiKey;
      const effectiveApiSecret = Object.hasOwn(next, 'apiSecret') ? next.apiSecret : effectiveConfig.sms?.apiSecret;

      if (effectiveProvider) {
        if (!effectiveFrom?.trim()) {
          throw new FlareBaseError(400, 'SMS provider requires a "from" phone number.', undefined, 'validation-failed');
        }
        if (effectiveProvider === 'twilio' && (!effectiveSid?.trim() || !effectiveToken?.trim())) {
          throw new FlareBaseError(400, 'Twilio requires both Account SID and Auth Token.', undefined, 'validation-failed');
        }
        if (effectiveProvider === 'messagebird' && !effectiveApiKey?.trim()) {
          throw new FlareBaseError(400, 'MessageBird requires an API key.', undefined, 'validation-failed');
        }
        if (effectiveProvider === 'vonage' && (!effectiveApiKey?.trim() || !effectiveApiSecret?.trim())) {
          throw new FlareBaseError(400, 'Vonage requires both API key and API secret.', undefined, 'validation-failed');
        }
      }
      nextSms = next;
    }

    let nextCaptcha: RuntimeCaptchaSettingsData | null = null;
    if (body.captcha) {
      const prev = snapshot?.captcha ?? {};
      const next: RuntimeCaptchaSettingsData = { ...prev };
      if (body.captcha.enabled !== undefined) next.enabled = body.captcha.enabled;
      if (body.captcha.siteKey !== undefined) {
        next.siteKey = normalizeNullableStringField(body.captcha.siteKey) ?? null;
      }
      if (body.captcha.secretKey !== undefined) {
        next.secretKey = normalizeNullableStringField(body.captcha.secretKey) ?? null;
      }
      if (body.captcha.hostnames !== undefined) {
        next.hostnames = body.captcha.hostnames.map(normalizeCaptchaHostnameInput);
      }
      if (body.captcha.siteverifyTimeout !== undefined) {
        next.siteverifyTimeout = body.captcha.siteverifyTimeout;
      }

      const baseCaptchaObj = typeof effectiveConfig.captcha === 'object' && effectiveConfig.captcha !== null
        ? effectiveConfig.captcha
        : undefined;
      const effectiveEnabled = next.enabled !== undefined ? next.enabled : Boolean(effectiveConfig.captcha);
      if (effectiveEnabled) {
        const effectiveSiteKey = Object.hasOwn(next, 'siteKey')
          ? next.siteKey
          : (c.env.CAPTCHA_SITE_KEY ?? baseCaptchaObj?.siteKey);
        const effectiveSecretKey = Object.hasOwn(next, 'secretKey')
          ? next.secretKey
          : (c.env.TURNSTILE_SECRET ?? (effectiveConfig.release !== true ? baseCaptchaObj?.secretKey : undefined));
        if (!effectiveSiteKey?.trim() || !effectiveSecretKey?.trim()) {
          throw new FlareBaseError(
            400,
            'CAPTCHA requires both Site Key and Secret Key when enabled.',
            undefined,
            'validation-failed',
          );
        }
        if (effectiveConfig.release === true) {
          const baseHostnames = Array.isArray(baseCaptchaObj?.hostnames) ? baseCaptchaObj.hostnames : [];
          const envHostnames = c.env.CAPTCHA_HOSTNAMES
            ? c.env.CAPTCHA_HOSTNAMES.split(',').map((h: string) => h.trim()).filter(Boolean)
            : [];
          const effectiveHostnames = Array.isArray(next.hostnames) ? next.hostnames : [...baseHostnames, ...envHostnames];
          if (effectiveHostnames.length === 0) {
            throw new FlareBaseError(
              400,
              'CAPTCHA requires at least one hostname when enabled in release mode.',
              undefined,
              'validation-failed',
            );
          }
        }
      }
      nextCaptcha = next;
    }

    if (nextEmailProvider) await saveRuntimeSetting(c.env, 'email.provider', nextEmailProvider, true);
    if (nextPush) {
      await saveRuntimeSetting(c.env, 'push', nextPush, true);
      clearFcmAccessTokenCache();
    }
    if (nextSms) await saveRuntimeSetting(c.env, 'sms', nextSms, true);
    if (nextCaptcha) await saveRuntimeSetting(c.env, 'captcha', nextCaptcha, true);

    return c.json(buildIntegrationsResponse(c.env));
  });

  // DELETE /admin/api/data/settings/integrations — reset integration runtime overrides
  const adminResetIntegrationsSettings = createRoute({
    operationId: 'adminResetIntegrationsSettings',
    method: 'delete',
    path: '/settings/integrations',
    tags: ['admin'],
    summary: 'Reset runtime integration settings to defaults',
    request: {
      query: z.object({
        section: z.enum(['email', 'push', 'sms', 'captcha']).optional(),
      }),
    },
    responses: {
      200: { description: 'Reset integration settings', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminResetIntegrationsSettings, async (c) => {
    const section = c.req.query('section');
    const keysToDelete = section === 'email'
      ? (['email.provider'] as const)
      : section === 'push'
        ? (['push'] as const)
        : section === 'sms'
          ? (['sms'] as const)
          : section === 'captcha'
            ? (['captcha'] as const)
            : (['email.provider', 'push', 'sms', 'captcha'] as const);
    await deleteRuntimeSettings(c.env, keysToDelete);
    if (!section || section === 'push') {
      clearFcmAccessTokenCache();
    }
    return c.json({ ok: true, ...buildIntegrationsResponse(c.env) });
  });
}
