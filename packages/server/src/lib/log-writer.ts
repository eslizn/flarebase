import type { AnalyticsLogsMode } from '@flarebase/shared';
import type { AnalyticsLogEntry } from './cloudflare/analytics-data.js';
import type { WorkerBackground } from './cloudflare/runtime-types.js';
import { getAnalytics } from './worker-bindings.js';
import type { Env } from '../types.js';

export interface LogWriterOptions {
  mode?: AnalyticsLogsMode;
}

function writeConsoleLog(entry: AnalyticsLogEntry): void {
  const ts = new Date(entry.timestamp || Date.now()).toISOString();
  const cat = entry.category ? ` [${entry.category}]` : '';
  const line = `[${ts}]${cat} ${entry.method} ${entry.path} ${entry.status} ${entry.duration}ms${entry.userId ? ` user=${entry.userId}` : ''}${entry.error ? ` error=${entry.error}` : ''}`;
  if (entry.status >= 500) {
    console.error(line);
  } else if (entry.status >= 400) {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogWriter(
  env: Pick<Env, 'ANALYTICS' | 'LOGS' | 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>,
  execution?: WorkerBackground,
  options?: LogWriterOptions,
): { write(entry: AnalyticsLogEntry): void } {
  const mode = options?.mode ?? 'auto';
  if (mode === 'off') {
    return { write: () => {} };
  }
  if (mode === 'console') {
    return { write: writeConsoleLog };
  }
  if (mode === 'do') {
    return { write: getAnalytics({ LOGS: env.LOGS }, execution)?.recordLog ?? writeConsoleLog };
  }
  return { write: getAnalytics(env, execution)?.recordLog ?? writeConsoleLog };
}
