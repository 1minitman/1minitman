import { expect, test } from 'bun:test';
import { BATCH_MAX_KEY, batchMax, createBatchLimit } from './batch-limit';

// GAP-MOD18-18: the limit is the remote-config value of `analytics.batch_max_events`; anything
// but a whole number of at least 1 is "not set", so every batch answers 503.
test('the reader asks remote config for analytics.batch_max_events', async () => {
  const asked: string[] = [];
  const limit = createBatchLimit({
    get: (key) => {
      asked.push(key);
      return Promise.resolve(50);
    },
  });
  expect(await limit.max()).toBe(50);
  expect(asked).toEqual([BATCH_MAX_KEY]);
  expect(BATCH_MAX_KEY).toBe('analytics.batch_max_events');
});

test('not set, or not a whole number of at least 1, is no maximum', async () => {
  expect(await createBatchLimit({ get: () => Promise.resolve(null) }).max()).toBeNull();
  for (const value of [0, -1, 2.5, '50', Number.MAX_SAFE_INTEGER + 2, undefined]) {
    expect(batchMax(value)).toBeNull();
  }
  expect(batchMax(1)).toBe(1);
});
