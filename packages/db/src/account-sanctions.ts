import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// The account-sanction rules shared by the API (MOD-05-API-05, -06) and the worker's
// `restrictions.expire` (MOD-05-WRK-01) (P-0401, P-0403; TRX-214, TRX-217): one copy, so an admin
// lift, an unban and an expiry settle the account the same way. Every helper runs inside the
// caller's transaction, after the caller has locked the member's `users` row.

/** `account_status_t` [SQL]. */
export type AccountStatus =
  'onboarding' | 'active' | 'restricted' | 'suspended' | 'banned' | 'deletion_pending' | 'deleted';

/** `restriction_kind_t` [SQL]. */
export type RestrictionKind = 'restricted' | 'suspended' | 'banned';

/** The statuses a sanction change may set or replace; others (onboarding, deletion) stay. */
const SANCTIONABLE: ReadonlySet<AccountStatus> = new Set(['active', 'restricted', 'suspended']);

const STATUS_OF: Record<RestrictionKind, AccountStatus> = {
  banned: 'banned',
  suspended: 'suspended',
  restricted: 'restricted',
};
const SEVERITY: Record<RestrictionKind, number> = { banned: 3, suspended: 2, restricted: 1 };

/**
 * `users.status` from the live sanctions (MOD-05 rules 9–12, 14): the most severe kind, else
 * `active`. A status outside active, restricted and suspended (onboarding, deletion pending,
 * banned, deleted) is never changed by it, except `banned` when the caller is the unban path
 * (`liftingBan`, rule 14, after its approval): a ban is lifted only there.
 */
export const recomputedStatus = (
  current: AccountStatus,
  liveKinds: readonly RestrictionKind[],
  options: { liftingBan?: boolean } = {},
): AccountStatus => {
  const liftable =
    SANCTIONABLE.has(current) || (options.liftingBan === true && current === 'banned');
  if (!liftable) return current;
  const worst = [...liveKinds].sort((a, b) => SEVERITY[b] - SEVERITY[a])[0];
  return worst ? STATUS_OF[worst] : 'active';
};

/** The kinds of the member's live sanctions (not lifted, started, not ended). */
export const liveKinds = async (tx: Tx, memberId: string): Promise<RestrictionKind[]> =>
  (
    await tx.execute<{ kind: RestrictionKind }>(sql`
      SELECT kind::text AS kind FROM account_restrictions
       WHERE user_id = ${memberId}::uuid AND lifted_at IS NULL AND starts_at <= now()
         AND (ends_at IS NULL OR ends_at > now())`)
  ).map((row) => row.kind);

/**
 * `users.status` from the live sanctions, written when it changes; answers the new status. The
 * unban path passes `liftingBan`.
 */
export const settleAccountStatus = async (
  tx: Tx,
  memberId: string,
  current: AccountStatus,
  options: { liftingBan?: boolean } = {},
): Promise<AccountStatus> => {
  const next = recomputedStatus(current, await liveKinds(tx, memberId), options);
  if (next !== current) {
    await tx.execute(sql`UPDATE users SET status = ${next}::account_status_t
                          WHERE id = ${memberId}::uuid`);
  }
  return next;
};

/**
 * Shows the profile again only if it is hidden for `reason`: a main-photo hide, a sanction's
 * `restricted` or any other reason stays. The caller decides whether the account may be shown at
 * all (not while still suspended or banned).
 */
export const unhideProfile = async (
  tx: Tx,
  memberId: string,
  reason: 'suspended' | 'banned',
): Promise<void> => {
  await tx.execute(sql`
    UPDATE profiles SET is_hidden = false, hidden_reason = NULL
     WHERE user_id = ${memberId}::uuid AND hidden_reason = ${reason}`);
};
