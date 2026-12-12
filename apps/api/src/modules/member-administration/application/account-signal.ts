import type { AccountStatus } from '../domain/standing';

/**
 * Tells the member's open clients that a sanction was created or lifted (MOD-05 plan §4.2, [TR
 * §8.3]): called after the transaction commits, by the admin sanction routes (MOD-05-API-03/04)
 * and the `restrictions.expire` job. Never rejects: a failure is logged and the row stays.
 */
export interface AccountSignal {
  changed(memberId: string, status: AccountStatus): Promise<void>;
  /**
   * Only the member's entitlements changed (a comp grant, MOD-05-API-04): clears `ent:{user_id}`,
   * then sends `entitlements.changed`. Never rejects.
   */
  entitlementsChanged(memberId: string): Promise<void>;
}
