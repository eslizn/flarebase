/**
 * CLI: `flarebase settings` — Read, update, and reset Layer A runtime settings
 * stored encrypted in D1 (`_runtime_settings`).
 */
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import chalk from 'chalk';
import { assertHttpUrl, fetchWithTimeout } from '../lib/fetch-with-timeout.js';
import { resolveServerUrl, resolveServiceKey } from '../lib/resolve-options.js';
import { isCliStructuredError, raiseCliError } from '../lib/agent-contract.js';
import { isJson, isQuiet } from '../lib/cli-context.js';

const SECTION_ENDPOINTS = {
  auth: '/admin/api/data/auth/settings',
  'email-templates': '/admin/api/data/email/templates',
  integrations: '/admin/api/data/settings/integrations',
} as const;

type SettingsSection = keyof typeof SECTION_ENDPOINTS;

const INTEGRATION_SECTIONS = new Set(['email', 'push', 'sms', 'captcha']);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function resolveSectionEndpoint(section: string): { section: SettingsSection; endpoint: string } {
  if (!Object.hasOwn(SECTION_ENDPOINTS, section)) {
    raiseCliError({
      code: 'invalid_settings_section',
      field: 'section',
      message: `Unknown settings section '${section}'.`,
      hint: 'Valid sections are: auth, email-templates, integrations.',
    });
  }
  const typedSection = section as SettingsSection;
  return { section: typedSection, endpoint: SECTION_ENDPOINTS[typedSection] };
}

function parseAssignmentValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(raw)) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  if (
    (raw.startsWith('{') && raw.endsWith('}'))
    || (raw.startsWith('[') && raw.endsWith(']'))
    || (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function assignDotPath(target: Record<string, unknown>, keyPath: string, value: unknown): void {
  const segments = keyPath.split('.').map((part) => part.trim()).filter(Boolean);
  if (segments.length === 0) {
    raiseCliError({
      code: 'invalid_set_assignment',
      field: 'set',
      message: `Invalid property path '${keyPath}'.`,
      hint: 'Use --set path.to.field=value.',
    });
  }
  for (const segment of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      raiseCliError({
        code: 'invalid_set_assignment',
        field: 'set',
        message: `Forbidden property path segment '${segment}'.`,
      });
    }
  }

  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i];
    const existing = cursor[key];
    if (existing !== undefined && (typeof existing !== 'object' || existing === null || Array.isArray(existing))) {
      raiseCliError({
        code: 'invalid_set_assignment',
        field: 'set',
        message: `Cannot assign nested path under non-object key '${key}'.`,
      });
    }
    if (!Object.hasOwn(cursor, key) || cursor[key] === undefined) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

function parseJsonObjectInput(raw: string, sourceLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    raiseCliError({
      code: 'invalid_json_input',
      message: `Invalid JSON from ${sourceLabel}: ${(err as Error).message}`,
      hint: 'Pass a valid JSON object matching the target settings schema.',
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    raiseCliError({
      code: 'invalid_json_input',
      message: `Expected a JSON object from ${sourceLabel}.`,
      hint: 'Wrap fields in { ... }.',
    });
  }
  return parsed as Record<string, unknown>;
}

async function requestSettingsApi(
  url: string,
  serviceKey: string,
  init?: RequestInit,
): Promise<unknown> {
  try {
    assertHttpUrl(url, 'settings URL');
    const response = await fetchWithTimeout(url, {
      ...init,
      redirect: 'error',
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        'X-FlareBase-Service-Key': serviceKey,
        ...(init?.headers ?? {}),
      },
    });
    const text = await response.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }
    if (!response.ok) {
      const msg = (data && typeof data === 'object' && 'message' in data && typeof data.message === 'string')
        ? data.message
        : `HTTP ${response.status}`;
      raiseCliError({
        code: 'settings_request_failed',
        message: `Settings request failed (${response.status}): ${msg}`,
        hint: 'Check --url, --service-key, and payload fields, then retry.',
      });
    }
    return data;
  } catch (err) {
    if (isCliStructuredError(err)) throw err;
    raiseCliError({
      code: 'settings_connection_failed',
      message: `Failed to reach FlareBase worker: ${(err as Error).message}`,
      hint: 'Verify the worker URL or local dev server is running.',
    });
  }
}

function collectSetOption(val: string, prev: string[]): string[] {
  return [...prev, val];
}

export function createSettingsCommand(): Command {
  const command = new Command('settings')
    .description('Read, update, and reset runtime settings (auth, email-templates, integrations)');

  command
    .command('get <section>')
    .description('Fetch current runtime/merged settings for a section (auth, email-templates, integrations)')
    .option('--url <url>', 'Worker URL (default: FLAREBASE_URL or http://localhost:8787)')
    .option('--service-key <key>', 'Service Key (or set FLAREBASE_SERVICE_KEY env)')
    .action(async (sectionArg: string, options: { url?: string; serviceKey?: string }) => {
      const { endpoint } = resolveSectionEndpoint(sectionArg);
      const serviceKey = resolveServiceKey(options);
      const baseUrl = resolveServerUrl({ url: options.url }, false) || 'http://localhost:8787';
      const data = await requestSettingsApi(`${baseUrl}${endpoint}`, serviceKey);
      if (isJson()) {
        console.log(JSON.stringify({ status: 'success', section: sectionArg, settings: data }));
        return;
      }
      console.log(JSON.stringify(data, null, 2));
    });

  command
    .command('set <section>')
    .description('Update runtime settings for a section (auth, email-templates, integrations)')
    .option('--url <url>', 'Worker URL (default: FLAREBASE_URL or http://localhost:8787)')
    .option('--service-key <key>', 'Service Key (or set FLAREBASE_SERVICE_KEY env)')
    .option('--data <json>', 'JSON payload to send')
    .option('--file <path>', 'Path to a JSON payload file')
    .option('--set <path=value>', 'Set a nested key (repeatable, e.g. --set miniPrograms.wechat.enabled=true)', collectSetOption, [] as string[])
    .action(async (sectionArg: string, options: {
      url?: string;
      serviceKey?: string;
      data?: string;
      file?: string;
      set: string[];
    }) => {
      const { section, endpoint } = resolveSectionEndpoint(sectionArg);
      const payload: Record<string, unknown> = options.file
        ? parseJsonObjectInput(readFileSync(resolve(process.cwd(), options.file), 'utf-8'), options.file)
        : options.data
          ? parseJsonObjectInput(options.data, '--data')
          : {};

      for (const assignment of options.set ?? []) {
        const eqIndex = assignment.indexOf('=');
        if (eqIndex <= 0) {
          raiseCliError({
            code: 'invalid_set_assignment',
            field: 'set',
            message: `Invalid --set expression '${assignment}'. Expected key=value.`,
            hint: 'Example: --set phoneAuth=true --set miniPrograms.wechat.appId=wx123',
          });
        }
        const keyPath = assignment.slice(0, eqIndex);
        const rawVal = assignment.slice(eqIndex + 1);
        assignDotPath(payload, keyPath, parseAssignmentValue(rawVal));
      }

      if (Object.keys(payload).length === 0) {
        raiseCliError({
          code: 'empty_settings_payload',
          message: 'No settings updates specified.',
          hint: 'Provide --data <json>, --file <path>, or one or more --set key=value flags.',
        });
      }

      const serviceKey = resolveServiceKey(options);
      const baseUrl = resolveServerUrl({ url: options.url }, false) || 'http://localhost:8787';
      const data = await requestSettingsApi(`${baseUrl}${endpoint}`, serviceKey, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });

      if (isJson()) {
        console.log(JSON.stringify({ status: 'success', section, settings: data }));
        return;
      }
      if (!isQuiet()) {
        console.log(chalk.green('✅'), `Updated '${section}' runtime settings.`);
      }
      console.log(JSON.stringify(data, null, 2));
    });

  command
    .command('reset <section>')
    .description('Reset runtime overrides back to flarebase.config.ts / env defaults')
    .option('--url <url>', 'Worker URL (default: FLAREBASE_URL or http://localhost:8787)')
    .option('--service-key <key>', 'Service Key (or set FLAREBASE_SERVICE_KEY env)')
    .option('--integration <name>', 'When resetting integrations, only reset one: email, push, sms, or captcha')
    .action(async (sectionArg: string, options: {
      url?: string;
      serviceKey?: string;
      integration?: string;
    }) => {
      const { section, endpoint } = resolveSectionEndpoint(sectionArg);
      let requestUrlSuffix = '';
      if (options.integration) {
        if (section !== 'integrations') {
          raiseCliError({
            code: 'invalid_integration_flag',
            field: 'integration',
            message: '--integration is only supported when resetting the integrations section.',
          });
        }
        if (!INTEGRATION_SECTIONS.has(options.integration)) {
          raiseCliError({
            code: 'invalid_integration_section',
            field: 'integration',
            message: `Unknown integration '${options.integration}'.`,
            hint: 'Valid integrations are: email, push, sms, captcha.',
          });
        }
        requestUrlSuffix = `?section=${encodeURIComponent(options.integration)}`;
      }

      const serviceKey = resolveServiceKey(options);
      const baseUrl = resolveServerUrl({ url: options.url }, false) || 'http://localhost:8787';
      const data = await requestSettingsApi(`${baseUrl}${endpoint}${requestUrlSuffix}`, serviceKey, {
        method: 'DELETE',
      });

      if (isJson()) {
        console.log(JSON.stringify({ status: 'success', section, ...(options.integration ? { integration: options.integration } : {}), result: data }));
        return;
      }
      if (!isQuiet()) {
        const targetLabel = options.integration ? `${section} (${options.integration})` : section;
        console.log(chalk.green('✅'), `Reset '${targetLabel}' runtime settings to defaults.`);
      }
      console.log(JSON.stringify(data, null, 2));
    });

  return command;
}

export const settingsCommand = createSettingsCommand();
