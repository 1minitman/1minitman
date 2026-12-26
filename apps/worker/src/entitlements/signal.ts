import {
  createEntitlementSignal,
  type EntitlementSignal,
  type EntitlementSignalRedis,
} from '@1minitman/entitlements';
import { errorLabel, type Logger } from '../platform/logger';
import { publishTimeoutMs } from '../platform/redis-timeouts';

// The worker's entitlement signal (MOD-10-API-02, P-0507; plan section 4.2): once a job's grant or
// revoke has committed (billing.sync, entitlements.reconcile, the ports), `ent:{user_id}` is cleared
// and `entitlements.changed` reaches that member's sockets. Call it once per affected member after
// the commit (a store TRANSFER moves two members). A failure is logged as a warning and the job
// goes on: the change stands and the cached record rebuilds on its next read.

export const createWorkerEntitlementSignal = (
  redis: EntitlementSignalRedis,
  logger: Logger,
): EntitlementSignal =>
  createEntitlementSignal({
    redis,
    // P-1006 (TRX-782): `vendors.redis.publish_timeout_ms` as the runner last read it.
    timeoutMs: publishTimeoutMs,
    onError: (_memberId, error) =>
      logger.warn('entitlement signal failed', { error: errorLabel(error) }),
  });

/** `entitlementsChanged(redis, logger, memberId)`: the one-off form of the signal. */
export const entitlementsChanged = (
  redis: EntitlementSignalRedis,
  logger: Logger,
  memberId: string,
): Promise<void> => createWorkerEntitlementSignal(redis, logger).changed(memberId);
