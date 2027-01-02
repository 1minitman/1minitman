import { describe, expect, test } from 'bun:test';
import { acquireAdvisoryTestLock, databaseReady, SITE_QUEUE_TEST_LOCK } from './test-env';

// P-1469 (TRX-1244): the site-queue lock's two modes, on a key of this file's own (the real key
// is held by the API and worker suites meanwhile on CI, and a shared request queues behind any
// waiting exclusive one). Tests that write queued publish runs hold it shared and still run
// together; a test that reads or clears every queued run holds it exclusive and runs alone.

const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });
const KEY = 4_719_000 + Math.floor(Math.random() * 1000);

/** Whether `promise` settles within `ms`. */
const within = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

describe.skipIf(!ready)('the site-queue test lock (P-1469)', () => {
  test('its own key, beside the shared-tables lock', () => {
    expect(SITE_QUEUE_TEST_LOCK).toBe(4_710_002);
  });

  test('two shared holders overlap: writers are not run one at a time', async () => {
    const first = await acquireAdvisoryTestLock(KEY, 'shared', url);
    const second = acquireAdvisoryTestLock(KEY, 'shared', url);
    try {
      expect(await within(second, 5_000)).toBe(true);
    } finally {
      await (
        await second
      )();
      await first();
    }
  });

  test('an exclusive holder waits for the shared ones, and a shared one for it', async () => {
    const shared = await acquireAdvisoryTestLock(KEY, 'shared', url);
    const exclusive = acquireAdvisoryTestLock(KEY, 'exclusive', url);
    expect(await within(exclusive, 500)).toBe(false);
    await shared();
    expect(await within(exclusive, 10_000)).toBe(true);
    const later = acquireAdvisoryTestLock(KEY, 'shared', url);
    expect(await within(later, 500)).toBe(false);
    await (
      await exclusive
    )();
    expect(await within(later, 10_000)).toBe(true);
    await (
      await later
    )();
  });
});
