import type { Database } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { createMemberEvents, type MemberEventRedis } from '../realtime/member-events';
import {
  PUBLISH_TIMEOUT_MS,
  publishTimeoutMs,
  readPublishTimeoutMs,
  refreshPublishTimeout,
  timeoutValue,
} from './redis-timeouts';

// P-1006 (TRX-782): `vendors.redis.publish_timeout_ms`, read when each job run starts.

/** A query that answers the key's row, or no row. */
const answering = (value: unknown) =>
  (() => Promise.resolve(value === undefined ? [] : [{ value }])) as never;
const databaseAnswering = (sql: unknown) => ({ sql }) as unknown as Database;

describe('vendors.redis.publish_timeout_ms (P-1006)', () => {
  test("a whole number within 100..10000 is the run's timeout", async () => {
    expect(await readPublishTimeoutMs(answering(100))).toBe(100);
    expect(await readPublishTimeoutMs(answering(10000))).toBe(10000);
  });

  test('missing, unset, out of bounds or not a whole number: the coded 1000 ms', async () => {
    for (const value of [undefined, null, 99, 10001, 250.5, '500']) {
      expect(await readPublishTimeoutMs(answering(value))).toBe(PUBLISH_TIMEOUT_MS);
    }
    expect(PUBLISH_TIMEOUT_MS).toBe(1000);
  });

  test('a run holds the value read; a failed read keeps the last one', async () => {
    expect(publishTimeoutMs()).toBe(1000);
    await refreshPublishTimeout({ database: databaseAnswering(answering(250)) });
    expect(publishTimeoutMs()).toBe(250);
    const failing = () => Promise.reject(new Error('down'));
    await refreshPublishTimeout({ database: databaseAnswering(failing) });
    expect(publishTimeoutMs()).toBe(250);
    await refreshPublishTimeout({ database: databaseAnswering(answering(undefined)) });
    expect(publishTimeoutMs()).toBe(1000);
  });

  test('a timeout is a number, or a getter read each time', () => {
    let ms = 5;
    const getter = () => ms;
    expect(timeoutValue(7)).toBe(7);
    expect(timeoutValue(getter)).toBe(5);
    ms = 9;
    expect(timeoutValue(getter)).toBe(9);
  });

  test("a publisher's timeoutMs bounds each publish, read at each publish", async () => {
    const redis: MemberEventRedis = { publish: () => new Promise(() => {}), close: () => {} };
    let ms = 5;
    const events = createMemberEvents(redis, () => ms);
    const frame = { userId: 'a', type: 'intro.ended', data: {} };
    let started = performance.now();
    expect(await events.publish([frame])).toBe(1);
    expect(performance.now() - started).toBeLessThan(200);
    ms = 30;
    started = performance.now();
    expect(await events.publish([frame])).toBe(1);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });
});
