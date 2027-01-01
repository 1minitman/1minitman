import { queueUrl } from '../platform/test-database';
import { createBillingEventLock, type BillingEventLock } from './billing-event-lock';

/**
 * P-1405: `billing.sync`'s event locks for a test file, on the queue login's direct URL as in the
 * worker. Connected on first use, so a file that skips itself (no database URLs) never connects;
 * `close` it in the file's `afterAll`.
 */
export const eventLockForTests = (): BillingEventLock => {
  let lock: BillingEventLock | null = null;
  const open = () => (lock ??= createBillingEventLock({ url: queueUrl ?? '' }));
  return {
    take: (eventId) => open().take(eventId),
    held: (eventId) => open().held(eventId),
    release: (eventId) => open().release(eventId),
    async close() {
      await lock?.close();
      lock = null;
    },
  };
};
