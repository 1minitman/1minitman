import type { ProblemCode } from '../errors/registry';
import { ACCOUNT_STATUSES } from '../schemas/member-me';

/*
 * What the member guard can answer (GAP-MOD19-12, P-0604). The API's `requireMember()` reads its
 * defaults and its refusal for each account status from here, and each member route declares
 * `memberGuardProblems(allow)` with the same `allow` its guard gets, so a route's contract names
 * every answer the guard can give it and the two cannot drift apart.
 */

/** `account_status_t` [SQL]. */
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** What every member route accepts unless it widens the list (GAP-MOD03-62). */
export const DEFAULT_MEMBER_STATUSES: readonly AccountStatus[] = ['active', 'restricted'];

/** The statuses of the routes that serve an account still in sign-up (onboarding, setup). */
export const ONBOARDING_MEMBER_STATUSES: readonly AccountStatus[] = [
  'onboarding',
  'active',
  'restricted',
];

/** Every status but `deleted`: `GET /v1/me`, sessions, sign-out, standing and appeals (GAP-MOD03-75). */
export const LIVE_MEMBER_STATUSES: readonly AccountStatus[] = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
];

/** `POST /v1/reports`: a suspended member can still report (GAP-MOD03-62). */
export const REPORT_MEMBER_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
];

/**
 * `POST /v1/auth/reauth/start` and `POST /v1/auth/reauth` (GAP-MOD03-113, P-0727): the default
 * statuses and the two whose limited session keeps the data export (TRX-005), which is M+ and so
 * needs the re-auth window. Nothing else a suspended or banned member cannot do opens with it.
 */
export const REAUTH_MEMBER_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
  'banned',
];

/**
 * `POST /v1/help/articles/{slug}/vote` (GAP-MOD14-64, P-0784): the default statuses and a
 * suspended or banned member, who most needs the help articles (how appeals work) and reads them
 * without a guard; H6 opens H1 for them (P-0785). Only the vote: feedback and support requests
 * keep the default guard.
 */
export const HELP_VOTE_MEMBER_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
  'banned',
];

/**
 * `POST` and `GET /v1/me/privacy-requests` (P-0802, GAP-MOD16-63): the default statuses and the
 * two refused AS2's self-service deletion, whose limited session asks the DPO here instead
 * (coordinator, 21 Dec 2026). A scheduled deletion is not among them: AS5 Keep comes first.
 */
export const PRIVACY_REQUEST_MEMBER_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
  'banned',
];

/** The sign-in routes a signed-in member of any live status uses (sign-in-routes.ts). */
export const SIGNED_IN_MEMBER_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
];

/**
 * `PUT /v1/me/privacy/marketing` (P-1485, GAP-MOD16-73): every signed-in status, so a withdrawal
 * is never refused by the account's status (coordinator, 2 Jan 2027). A grant still needs an
 * active or restricted account; the route refuses the others with the guard's own answer.
 */
export const MARKETING_CONSENT_MEMBER_STATUSES: readonly AccountStatus[] =
  SIGNED_IN_MEMBER_STATUSES;

/**
 * `POST /v1/me/deletion` (MOD-16-API-04, P-0624): the two statuses that may ask, and the ones whose
 * request the database answers instead of the guard. A suspended or banned account gets
 * `deletion_state` and uses the privacy request route, which respects legal holds (coordinator
 * ruling of 16 Dec 2026). A `deletion_pending` resend with the same `Idempotency-Key` is answered
 * from the idempotency store, and a new key is refused with `deletion_state`.
 */
export const DELETION_MEMBER_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
];

/**
 * `DELETE /v1/me/deletion`, Keep (AS5, MOD-16-API-04): a scheduled deletion, and the active or
 * restricted member whose "nothing scheduled" the database answers `deletion_state`, as the plan
 * words it, rather than the guard's `illegal_state`.
 */
export const KEEP_MEMBER_STATUSES: readonly AccountStatus[] = [
  'deletion_pending',
  'active',
  'restricted',
];

/**
 * The billing reads (BL1, BL2, the invoice PDF, the trial state) and a Flutterwave plan's cancel
 * (P-1245, TRX-1019): billing stays readable, and what a member pays for stays cancellable, while
 * restricted or suspended (MOD-10 plan §6, "Restricted and suspended"). Everything else refuses a
 * suspended member as before.
 */
export const BILLING_READ_STATUSES: readonly AccountStatus[] = [
  'active',
  'restricted',
  'suspended',
];

/**
 * The answer for a status a route does not accept (GAP-MOD03-62, rule 26): `onboarding` resumes
 * sign-up, `suspended` and `banned` go to H6, `deletion_pending` to AS5, and a deleted or missing
 * account ends the session. An `active` or `restricted` member outside a narrower list gets 409
 * `illegal_state`: the session is valid, so it must not be answered with a 401 that signs the
 * member out (P-0203).
 */
export const memberStatusRefusal = (status: AccountStatus | null) => {
  switch (status) {
    case 'active':
    case 'restricted':
      return 'illegal_state' as const;
    case 'onboarding':
      return 'onboarding_incomplete' as const;
    case 'suspended':
    case 'banned':
      return 'suspended' as const;
    case 'deletion_pending':
      return 'deletion_state' as const;
    default:
      return 'session_expired' as const;
  }
};

/**
 * Every problem `requireMember({ allow })` can answer: 401 without a valid token or for a revoked
 * session, 503 when the denylist or the account status cannot be read (fail closed), and the
 * refusal of each status `allow` leaves out.
 */
export const memberGuardProblems = (
  allow: readonly AccountStatus[] = DEFAULT_MEMBER_STATUSES,
): ProblemCode[] => [
  ...new Set<ProblemCode>([
    'unauthenticated',
    'session_expired',
    'dependency_unavailable',
    ...ACCOUNT_STATUSES.filter((status) => !allow.includes(status)).map(memberStatusRefusal),
  ]),
];
