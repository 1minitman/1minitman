import { scopeAllows, type Scope } from '../../admin-access';

/** What a review case offers its scope rule: its country, queue (kind) and claimant. */
export interface ReviewCaseScopeTarget {
  country: string | null;
  queue: string | null;
  claimedBy: string | null;
}

/**
 * The review queues' scope rule (MOD-01 rule 2 on `moderation_cases`): a grant covers a case by
 * its country, by its queue, or (`own`) by its claim. The media (A12) and badge (A10) reads use it
 * for one row, as `scopeCondition` does in SQL for lists, and so does the admin stream (P-1236).
 */
export const reviewCaseInScope = (
  scopes: readonly Scope[],
  target: ReviewCaseScopeTarget,
  adminId: string,
): boolean =>
  scopeAllows(
    scopes,
    { country: target.country, queue: target.queue, ownerAdminId: target.claimedBy },
    adminId,
  );

/**
 * P-1236 (TRX-1010): the admin stream's `review` events (media and badge queues). The event's
 * scope is the case (`queue`, `country`, `owner` = claimant), matched by the reads' own rule.
 */
export const reviewStreamVisible = (
  scopes: readonly Scope[],
  target: { queue?: string; country?: string; owner?: string },
  adminId: string,
): boolean =>
  reviewCaseInScope(
    scopes,
    {
      country: target.country ?? null,
      queue: target.queue ?? null,
      claimedBy: target.owner ?? null,
    },
    adminId,
  );
