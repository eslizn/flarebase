import assert from 'node:assert/strict';
import test from 'node:test';
import { cloudflareScheduleAlarm, cloudflareScheduler, cloudflareScheduleStore } from '../dist/index.js';

test('registers canonical, distinct provider crons while preserving an explicit empty set', () => {
  assert.deepEqual(cloudflareScheduler.registration([]), { crons: [] });
  assert.deepEqual(cloudflareScheduler.registration(['  0  3 * * * ', '0 * * * *', '0 3 * * *']), {
    crons: ['0 * * * *', '0 3 * * *'],
  });
  assert.throws(() => cloudflareScheduler.registration(['not-a-cron']));
});

test('dispatches exactly the provider wake identity and rejects invalid time before any run', async () => {
  const seen = [];
  async function deliver(wake) {
    seen.push(wake);
    return { complete: false };
  }
  const scheduledTime = Date.parse('2026-04-01T03:00:00Z');
  assert.deepEqual(await cloudflareScheduler.dispatch({ cron: '  0 * * * * ', scheduledTime }, deliver), { complete: false });
  assert.deepEqual(seen, [{ cron: '0 * * * *', scheduledTime }]);
  await assert.rejects(cloudflareScheduler.dispatch({ cron: '0 * * * *', scheduledTime: 8.65e15 }, deliver), /valid.*epoch/);
  await assert.rejects(cloudflareScheduler.dispatch({ cron: 'invalid', scheduledTime }, deliver));
  assert.equal(seen.length, 1);
  assert.throws(() => cloudflareScheduleStore(), /DB D1 binding is required/);
});

test('the durable alarm port retains the provider receiver and exact schedule time', async () => {
  let next = null;
  const storage = {
    async getAlarm() {
      assert.equal(this, storage);
      return next;
    },
    async setAlarm(time) {
      assert.equal(this, storage);
      next = time;
    },
  };
  const alarm = cloudflareScheduleAlarm(storage);
  assert.equal(await alarm.next(), null);
  await alarm.scheduleAt(1_800_000_000_000);
  assert.equal(await alarm.next(), 1_800_000_000_000);
});
