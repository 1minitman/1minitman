import type { DeletionReason } from '@1minitman/contracts';
import { DELETION_MEMBER_STATUSES, KEEP_MEMBER_STATUSES } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';

// Account deletion rules (MOD-16-API-04; MOD-16 plan rules 13–20; TRX-407; coordinator rulings of
// 16 Dec 2026). Pure: no database, no clock.

/** The account statuses that may ask for deletion (request_account_deletion(), migration 0196). */
export const DELETION_REQUEST_STATUSES = ['active', 'restricted'] as const;

/**
 * The statuses the request route lets through its guard: the two that may ask, and the two whose
 * request the database refuses with `deletion_state` (ruling: such members use the privacy request
 * route, which respects legal holds; erasure rights are routed, not denied). `deletion_pending` is
 * let through too, so that a resend with the same `Idempotency-Key` (from a new session: the first
 * request ended every session) is answered from the idempotency store; a new key from such an
 * account is refused by the database with `deletion_state`. The contracts' own list, which the
 * route's contract also declares (P-0604).
 */
export const DELETION_ROUTE_STATUSES = DELETION_MEMBER_STATUSES;

/**
 * Keep (AS5): a scheduled deletion is the only reason to call it, but an active or restricted
 * member is let through so that "nothing scheduled" is answered `deletion_state` by the database,
 * as the plan words it, not the guard's `illegal_state`. The contracts' own list (P-0604).
 */
export const KEEP_ROUTE_STATUSES = KEEP_MEMBER_STATUSES;

/** `session_revoke_reason` of every session a deletion ends (`sessions.revoke_reason` CHECK). */
export const DELETION_REVOKE_REASON = 'deletion';

/**
 * The subscription statuses that set `store_cancel_warned` (rule 16): a store subscription that
 * still renews or can resume (`subscription_status_t`). Coordinator ruling of 16 Dec 2026: a
 * `cancelled` one will not renew, so it does not warn; the list is stated here, not taken from
 * `uq_subs_one_live`'s set (which counts `cancelled` as live for double billing).
 */
export const STORE_WARNING_STATUSES = ['trialing', 'active', 'grace', 'on_hold', 'paused'] as const;
export const STORE_PROVIDERS = ['app_store', 'google_play'] as const;

/** The permission whose holders see a hold's LH reference in A36 Deletions (ruling Q7). */
export const LEGAL_HOLDS_PERMISSION = 'privacy.legal_holds';

/** The reasons, each once, in the order of the set (the database CHECK is a set). */
export const normalisedReasons = (reasons: readonly DeletionReason[]): DeletionReason[] => [
  ...new Set(reasons),
];

/** A note of only white space is no note. */
export const normalisedNote = (note: string | null | undefined): string | null => {
  if (note === null || note === undefined) return null;
  return note.trim().length === 0 ? null : note;
};

/** The SQLSTATE of a database error, looking through `cause`. */
export const sqlState = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
};

/**
 * The answer for a refusal of request_account_deletion() or cancel_account_deletion() (migration
 * 0196): 55000 'deletion state' and a second scheduled row (23505, uq_deletion_scheduled) are 409
 * `deletion_state`; a member gone meanwhile (P0002) is no longer signed in. Anything else is not
 * a refusal and is passed on.
 */
export const deletionRefusal = (error: unknown): ProblemError | null => {
  switch (sqlState(error)) {
    case '55000':
    case '23505':
      return new ProblemError('deletion_state');
    case 'P0002':
      return new ProblemError('unauthenticated');
    default:
      return null;
  }
};
