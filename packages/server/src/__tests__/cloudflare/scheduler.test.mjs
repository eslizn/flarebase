import assert from 'node:assert/strict';
import { test } from 'vitest';
import { cloudflareScheduleStore } from '../../lib/cloudflare/scheduler.js';

test('durable scheduled delivery requires the primary D1 binding', () => {
  assert.throws(() => cloudflareScheduleStore(), /DB D1 binding is required/);
});
