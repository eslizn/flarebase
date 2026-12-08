import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSettingsCommand } from '../src/commands/settings.js';
import { setContext } from '../src/lib/cli-context.js';
import { isCliStructuredError } from '../src/lib/agent-contract.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setContext({ verbose: false, quiet: false, json: false, nonInteractive: false });
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('flarebase settings command', () => {
  it('fetches settings for auth, email-templates, and integrations via Service Key', async () => {
    setContext({ verbose: false, quiet: true, json: true, nonInteractive: true });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => Response.json({ source: 'runtime', emailAuth: true }));
    vi.stubGlobal('fetch', fetchMock);

    await createSettingsCommand().parseAsync([
      'get', 'auth',
      '--url', 'https://app.example.com/',
      '--service-key', 'sk-test-123',
    ], { from: 'user' });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://app.example.com/admin/api/data/auth/settings',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-FlareBase-Service-Key': 'sk-test-123' }),
      }),
    );
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
      status: 'success',
      section: 'auth',
      settings: { source: 'runtime', emailAuth: true },
    });
  });

  it('updates runtime settings using --set dot-paths, --data, and --file', async () => {
    setContext({ verbose: false, quiet: true, json: true, nonInteractive: true });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => Response.json({ source: 'runtime' }));
    vi.stubGlobal('fetch', fetchMock);

    await createSettingsCommand().parseAsync([
      'set', 'auth',
      '--url', 'https://app.example.com',
      '--service-key', 'sk-test',
      '--set', 'phoneAuth=true',
      '--set', 'miniPrograms.wechat.enabled=true',
      '--set', 'miniPrograms.wechat.appId=wx123456',
      '--set', 'session.maxActiveSessions=5',
      '--set', 'allowedRedirectUrls=["https://app.example.com/*"]',
    ], { from: 'user' });

    const [, firstInit] = fetchMock.mock.calls[0]!;
    expect(firstInit?.method).toBe('PUT');
    expect(JSON.parse(String(firstInit?.body))).toEqual({
      phoneAuth: true,
      miniPrograms: {
        wechat: {
          enabled: true,
          appId: 'wx123456',
        },
      },
      session: {
        maxActiveSessions: 5,
      },
      allowedRedirectUrls: ['https://app.example.com/*'],
    });

    const dir = mkdtempSync(join(tmpdir(), 'flarebase-cli-settings-'));
    tempDirs.push(dir);
    const payloadFile = join(dir, 'email-payload.json');
    writeFileSync(payloadFile, JSON.stringify({ type: 'verification', subject: 'Hello {{appName}}' }), 'utf-8');

    await createSettingsCommand().parseAsync([
      'set', 'email-templates',
      '--url', 'https://app.example.com',
      '--service-key', 'sk-test',
      '--file', payloadFile,
      '--set', 'locale=ko',
    ], { from: 'user' });

    const [secondUrl, secondInit] = fetchMock.mock.calls[1]!;
    expect(secondUrl).toBe('https://app.example.com/admin/api/data/email/templates');
    expect(JSON.parse(String(secondInit?.body))).toEqual({
      type: 'verification',
      subject: 'Hello {{appName}}',
      locale: 'ko',
    });

    await createSettingsCommand().parseAsync([
      'set', 'integrations',
      '--url', 'https://app.example.com',
      '--service-key', 'sk-test',
      '--data', '{"captcha":{"enabled":false}}',
    ], { from: 'user' });

    const [thirdUrl, thirdInit] = fetchMock.mock.calls[2]!;
    expect(thirdUrl).toBe('https://app.example.com/admin/api/data/settings/integrations');
    expect(JSON.parse(String(thirdInit?.body))).toEqual({ captcha: { enabled: false } });
    expect(logSpy).toHaveBeenCalledTimes(3);
  });

  it('resets settings sections including --integration filtering', async () => {
    setContext({ verbose: false, quiet: true, json: true, nonInteractive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await createSettingsCommand().parseAsync([
      'reset', 'integrations',
      '--url', 'https://app.example.com',
      '--service-key', 'sk-test',
      '--integration', 'push',
    ], { from: 'user' });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://app.example.com/admin/api/data/settings/integrations?section=push',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('rejects unknown sections, empty payloads, prototype pollution, and invalid integration flags', async () => {
    let caught: unknown;
    try {
      await createSettingsCommand().parseAsync([
        'get', 'database',
        '--service-key', 'sk-test',
      ], { from: 'user' });
    } catch (err) {
      caught = err;
    }
    expect(isCliStructuredError(caught)).toBe(true);
    expect((caught as { payload: { code: string } }).payload.code).toBe('invalid_settings_section');

    caught = undefined;
    try {
      await createSettingsCommand().parseAsync([
        'set', 'auth',
        '--service-key', 'sk-test',
        '--set', '__proto__.polluted=true',
      ], { from: 'user' });
    } catch (err) {
      caught = err;
    }
    expect(isCliStructuredError(caught)).toBe(true);
    expect((caught as { payload: { code: string } }).payload.code).toBe('invalid_set_assignment');

    caught = undefined;
    try {
      await createSettingsCommand().parseAsync([
        'reset', 'auth',
        '--service-key', 'sk-test',
        '--integration', 'email',
      ], { from: 'user' });
    } catch (err) {
      caught = err;
    }
    expect(isCliStructuredError(caught)).toBe(true);
    expect((caught as { payload: { code: string } }).payload.code).toBe('invalid_integration_flag');
  });
});
