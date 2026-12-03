import type { AnalyticsLogEntry, RuntimeBackground } from '@flarebase/ports';
import { getAnalyticsPort } from './request-ports.js';
import type { Env } from '../types.js';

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
  execution?: RuntimeBackground,
): { write(entry: AnalyticsLogEntry): void } {
  return { write: getAnalyticsPort(env, execution)?.recordLog ?? writeConsoleLog };
}
