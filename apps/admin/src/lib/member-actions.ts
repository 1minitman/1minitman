import type { AdminSanctionOptions } from '@1minitman/contracts';

// The A11 single-member actions (MOD-05-ADM-03, P-0690; MOD-05 plan §3.2 A11, §4.1, §5): which
// actions an admin is offered, which reasons each dialog lists, and each request's body. The API
// decides everything again (permission, scope, rule 15, the state of the account): this only keeps
// the console from offering what would be refused.

export type ActionKey =
  | 'restrict'
  | 'lift_restriction'
  | 'suspend'
  | 'lift_suspension'
  | 'ban'
  | 'unban'
  | 'resolve_duplicate'
  | 'hide'
  | 'revoke_sessions'
  | 'rectify'
  | 'nickname_reset'
  | 'content_clear'
  | 'grant'
  | 'credit';

/** Each action's permission (MOD-05 plan §4.1). */
export const ACTION_PERMISSIONS: Record<ActionKey, string> = {
  restrict: 'users.restrict',
  lift_restriction: 'users.restrict',
  suspend: 'users.suspend',
  lift_suspension: 'users.suspend',
  ban: 'users.ban',
  unban: 'users.ban',
  resolve_duplicate: 'users.merge',
  hide: 'users.restrict',
  revoke_sessions: 'sessions.revoke',
  rectify: 'users.update',
  nickname_reset: 'users.update',
  content_clear: 'users.update',
  grant: 'entitlements.grant',
  credit: 'entitlements.grant',
};

/** The order of the Actions menu: sanctions first, then the rest. */
export const ACTION_ORDER: readonly ActionKey[] = [
  'restrict',
  'lift_restriction',
  'suspend',
  'lift_suspension',
  'ban',
  'unban',
  'resolve_duplicate',
  'hide',
  'revoke_sessions',
  'rectify',
  'nickname_reset',
  'content_clear',
  'grant',
  'credit',
];

/** Actions that go to a second admin (202 "Sent for approval"). */
export const APPROVAL_ACTIONS: ReadonlySet<ActionKey> = new Set([
  'ban',
  'unban',
  'resolve_duplicate',
]);

export interface MemberState {
  /** `users.status` from the header. */
  status: string;
  /** The live restrictions of the overview: their kind and id. */
  live: { id: string; kind: string }[];
}

/**
 * The actions offered for a member: those whose permission the admin holds and that the account's
 * state allows. A banned record takes only an unban (rule 18). Below 1024 px the record is
 * read-only except "Revoke sessions" (§5). Offline, nothing is offered (no write is queued).
 */
export const availableActions = (
  holds: (permission: string) => boolean,
  member: MemberState,
  view: { wide: boolean; online: boolean },
): ActionKey[] => {
  if (!view.online) return [];
  const live = new Set(member.live.map((item) => item.kind));
  const banned = member.status === 'banned' || live.has('banned');
  return ACTION_ORDER.filter((action) => {
    if (!holds(ACTION_PERMISSIONS[action])) return false;
    if (!view.wide && action !== 'revoke_sessions') return false;
    if (banned) return action === 'unban';
    switch (action) {
      case 'restrict':
        return !live.has('restricted');
      case 'lift_restriction':
        return live.has('restricted');
      case 'suspend':
        return !live.has('suspended');
      case 'lift_suspension':
        return live.has('suspended');
      case 'unban':
        return false;
      default:
        return true;
    }
  });
};

export type Reason = AdminSanctionOptions['reasons'][number];

/**
 * The reasons a dialog lists, by the server's `allowed_actions` only, never by the category (rule
 * 15 has one source, P-0695): an under-18 reason appears in the Ban dialog alone. Content clear
 * takes a sanction reason too (GAP-MOD05-09) and lists those a restriction may use.
 */
export const reasonsFor = (
  action: 'restrict' | 'suspend' | 'ban' | 'content_clear',
  reasons: readonly Reason[],
): Reason[] => {
  const use = action === 'content_clear' ? 'restrict' : action;
  return reasons.filter((reason) => reason.allowed_actions.includes(use));
};

/** A suspension without days is allowed only under a permanent reason (rule 11). */
export const permanentAllowed = (reason: Reason | undefined) => reason?.is_permanent === true;

/** The live restriction an action lifts. */
export const liveOf = (member: MemberState, kind: 'restricted' | 'suspended' | 'banned') =>
  member.live.find((item) => item.kind === kind);

/** The end of a day typed in the dialog, as the API's instant (UTC). */
export const endOfDay = (day: string) => `${day}T23:59:59.000Z`;
