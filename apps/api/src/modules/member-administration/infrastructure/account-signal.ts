import {
  ACCOUNT_RESTRICTED_EVENT,
  AccountRestrictedDataSchema,
  ENTITLEMENTS_CHANGED_EVENT,
  type ServerFrame,
} from '@1minitman/contracts';
import type { Logger } from '../../../platform/logger';
import type { LiveNumber } from '../../../platform/settings';
import { withTimeout } from '../../../platform/realtime/timeout';
import type { AccountSignal } from '../application/account-signal';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

/** `ent:{user_id}`, the resolved entitlements cache [DD §14]. */
export const entitlementCacheKey = (memberId: string) => `ent:${memberId}`;

export interface AccountSignalDeps {
  /** Deletes a Redis key (the shared client's `del`). */
  del(key: string): Promise<unknown>;
  /** `gateway.publishToUser`: `ch:user:{id}` through the relay. */
  publishToUser(memberId: string, frame: ServerFrame): Promise<void>;
  logger: Pick<Logger, 'warn'>;
  timeoutMs?: LiveNumber;
}

/**
 * The cached entitlements are cleared first, so a client that refetches on either event reads
 * the new set; then `account.restricted` and `entitlements.changed` go to the member's sockets.
 */
export const createAccountSignal = ({
  del,
  publishToUser,
  logger,
  timeoutMs = defaultRedisCommandTimeout,
}: AccountSignalDeps): AccountSignal => {
  const fail = (error: unknown) =>
    logger.warn('account signal failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  const clear = (memberId: string) =>
    withTimeout(del(entitlementCacheKey(memberId)), timeoutMs, 'entitlements clear');
  const entitlements = (memberId: string) =>
    withTimeout(
      publishToUser(memberId, { type: ENTITLEMENTS_CHANGED_EVENT, data: {} }),
      timeoutMs,
      'publish',
    );
  return {
    async entitlementsChanged(memberId) {
      try {
        await clear(memberId);
        await entitlements(memberId);
      } catch (error) {
        fail(error);
      }
    },
    async changed(memberId, status) {
      try {
        await clear(memberId);
        await withTimeout(
          publishToUser(memberId, {
            type: ACCOUNT_RESTRICTED_EVENT,
            data: AccountRestrictedDataSchema.parse({ status }),
          }),
          timeoutMs,
          'publish',
        );
        await entitlements(memberId);
      } catch (error) {
        fail(error);
      }
    },
  };
};
