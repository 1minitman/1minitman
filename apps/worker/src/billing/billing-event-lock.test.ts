import { afterAll, describe, expect, test } from 'bun:test';
import { databaseTestsReady, queueUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createBillingSync } from '../jobs/billing-sync';
import {
  BillingEventLockUnavailableError,
  createBillingEventLock,
  POOLED_EVENT_LOCK_REASON,
  type BillingEventLock,
} from './billing-event-lock';

// P-1405 (TRX-1180): billing.sync's event locks are session advisory locks, so they are taken on a
// direct connection only (coordinator, 1 Jan 2027; as P-1286's exclusive lock). A pooled URL is
// refused before anything connects, and the job then refuses to run.

const POOLED = [
  'postgres://u:p@ep-cool-name-123456-pooler.eu-central-1.aws.neon.tech/db',
  'postgres://u:p@db.example.invalid:6432/db',
  'postgres://u:p@db.example.invalid:5432/db?pgbouncer=true',
  'not a url',
  '',
];

describe('the event lock on a pooled URL (P-1405)', () => {
  test('is refused, with the reason, before any connection', () => {
    for (const url of POOLED) {
      let refused: unknown;
      try {
        createBillingEventLock({ url });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(BillingEventLockUnavailableError);
      expect((refused as BillingEventLockUnavailableError).code).toBe(
        'billing_event_lock_unavailable',
      );
      expect((refused as BillingEventLockUnavailableError).reason).toBe(POOLED_EVENT_LOCK_REASON);
    }
  });

  test('billing.sync refuses to run: it says why and touches no database and no vendor', async () => {
    const logger = recordingLogger();
    const touched: string[] = [];
    const database = new Proxy(
      {},
      {
        get: (_target, key) => {
          touched.push(String(key));
          throw new Error('the database was used');
        },
      },
    ) as never;
    const job = createBillingSync({
      revenueCat: () => {
        touched.push('revenueCat');
        return { subscriber: () => Promise.resolve(null) };
      },
      redis: () => {
        touched.push('redis');
        return null;
      },
      eventLock: () => createBillingEventLock({ url: POOLED[0]! }),
    });
    await expect(job.handle({}, { database, logger })).rejects.toBeInstanceOf(
      BillingEventLockUnavailableError,
    );
    expect(touched).toEqual([]);
    expect(logger.lines).toContainEqual({
      level: 'error',
      message: 'billing.sync will not run: fix QUEUE_DATABASE_URL',
      fields: { setting: 'QUEUE_DATABASE_URL', reason: POOLED_EVENT_LOCK_REASON },
    });
  });
});

describe.skipIf(!databaseTestsReady)('the event lock on the direct URL (P-1405)', () => {
  const opened: BillingEventLock[] = [];
  const lock = () => {
    const made = createBillingEventLock({ url: queueUrl! });
    opened.push(made);
    return made;
  };
  afterAll(async () => {
    await Promise.all(opened.map((l) => l.close()));
  });

  test('one run holds an event; another cannot take it until it is released', async () => {
    const event = crypto.randomUUID();
    const first = lock();
    const second = lock();
    expect(await first.take(event)).toBe(true);
    expect(await first.held(event)).toBe(true);
    expect(await second.take(event)).toBe(false);
    expect(await second.held(event)).toBe(false);
    // Another event is free meanwhile.
    const other = crypto.randomUUID();
    expect(await second.take(other)).toBe(true);
    await second.release(other);
    await first.release(event);
    expect(await first.held(event)).toBe(false);
    expect(await second.take(event)).toBe(true);
    await second.release(event);
  });

  test('closing a run releases what it still held', async () => {
    const event = crypto.randomUUID();
    const first = lock();
    expect(await first.take(event)).toBe(true);
    await first.close();
    const second = lock();
    expect(await second.take(event)).toBe(true);
    await second.release(event);
  });
});
