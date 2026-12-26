import type { Database } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import { createWorkerEntitlementSignal } from '../entitlements/signal';
import { deliverySettingsFromEnv } from '../notifications/settings';
import { accountSignalFromEnv } from '../realtime/account-signal';
import { adminEventsFromEnv } from '../realtime/admin-events';
import { memberEventsFromEnv } from '../realtime/member-events';
import { PUBLISH_TIMEOUT_MS, refreshPublishTimeout } from './redis-timeouts';

// P-1006 (TRX-782; review of #996): every publisher the worker builds from its environment times
// out at `vendors.redis.publish_timeout_ms` as the runner last read it, not at its coded 1000 ms.
// With the key at 150 ms, a publish to a Redis that never answers gives up near 150 ms.

const KEY_MS = 150;
const hung = () => new Promise<never>(() => {});
/** A Redis that takes every command and never answers. */
const hungRedis = { publish: hung, del: hung, send: hung, set: hung, close: () => {} } as never;
const connect = () => hungRedis;
const ENV = { REDIS_URL: 'redis://example.test:6379', APP_ENV: 'local' };
const at = (value: number) =>
  refreshPublishTimeout({
    database: { sql: () => Promise.resolve([{ value }]) } as unknown as Database,
  });

/** How long `work` took to settle, whichever way it settled. */
const took = async (work: () => Promise<unknown>) => {
  const started = performance.now();
  await work().catch(() => {});
  return performance.now() - started;
};
/** Near the key, and well short of the coded 1000 ms a missing getter would give. */
const atTheKey = (ms: number) => {
  expect(ms).toBeGreaterThanOrEqual(KEY_MS - 5);
  expect(ms).toBeLessThan(PUBLISH_TIMEOUT_MS - 300);
};

afterAll(() => at(PUBLISH_TIMEOUT_MS));

describe('the from-environment publishers read the held publish timeout (P-1006)', () => {
  test('member events', async () => {
    await at(KEY_MS);
    const events = memberEventsFromEnv(ENV, connect)!;
    atTheKey(await took(() => events.publish([{ userId: 'u', type: 't', data: {} }])));
  });

  test('the inbox signal of the delivery settings', async () => {
    await at(KEY_MS);
    const inbox = deliverySettingsFromEnv(ENV, () => {}, connect).inbox!;
    atTheKey(await took(() => inbox.changed('u')));
  });

  test('the account signal', async () => {
    await at(KEY_MS);
    const signal = accountSignalFromEnv(ENV, connect)!;
    atTheKey(await took(() => signal.changed('u', 'active')));
  });

  test('admin events', async () => {
    await at(KEY_MS);
    const events = adminEventsFromEnv(ENV, connect)!;
    atTheKey(await took(() => events.approvalDecided('a', 'r', 'approved')));
  });

  test('the entitlement signal', async () => {
    await at(KEY_MS);
    const warnings: string[] = [];
    const logger = { warn: (line: string) => void warnings.push(line) } as never;
    const signal = createWorkerEntitlementSignal(hungRedis, logger);
    atTheKey(await took(() => signal.changed('u')));
    expect(warnings).toEqual(['entitlement signal failed']);
  });

  test('positive control: at the coded value the same publish waits about a second', async () => {
    await at(PUBLISH_TIMEOUT_MS);
    const events = memberEventsFromEnv(ENV, connect)!;
    expect(
      await took(() => events.publish([{ userId: 'u', type: 't', data: {} }])),
    ).toBeGreaterThanOrEqual(PUBLISH_TIMEOUT_MS - 5);
  });
});
