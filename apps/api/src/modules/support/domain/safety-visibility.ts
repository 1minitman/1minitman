import { scopeAllows, type Scope } from '../../admin-access';

// Who may see a ticket in the staff inbox (MOD-14-API-followup-safety-channel-scope, P-0641; plan §4
// rule 10; ADM A27; TRX-425; coordinator rulings of 16 Dec 2026). A ticket on channel `safety` (a
// website safety report routed by `contact.route_submissions`, P-0640, or any other) belongs to
// trust and safety: it is seen only under a `cases.read` grant covering it, whether or not the
// admin holds `support.tickets`. Every other ticket is seen only under `support.tickets` in a scope
// covering it, as before. The inbox admits holders of either permission (GAP-MOD14-53). For anyone
// else a ticket does not exist: the queue leaves it out and every per-ticket route answers 404, as
// for a missing id (MOD-01 rule 2). The SQL twin is `infrastructure/safety-visibility-sql.ts`.

export const SAFETY_CHANNEL = 'safety';

/** The inbox's own permission, for every ticket not on channel `safety`. */
export const SUPPORT_TICKETS_PERMISSION = 'support.tickets';

/** The permission a safety ticket's reader must hold, in a scope covering the ticket. */
export const SAFETY_TICKET_PERMISSION = 'cases.read';

/** What a ticket offers to the rule: its channel and its member's country (null for a contact). */
export interface SafetyTicketTarget {
  channel: string;
  country: string | null;
}

/**
 * Whether a `cases.read` grant in `scope` covers a safety ticket: global, or the member's country
 * (a contact's ticket has none, so only global covers it), as `support.tickets` is matched
 * (TRX-331). `cases.read` may also be granted for a city or a case queue (0001's scope catalogue);
 * those cover no ticket (GAP-MOD14-54, decided by the coordinator, 16 Dec 2026).
 */
export const caseScopeCoversTicket = (scope: Scope, country: string | null): boolean => {
  switch (scope.kind) {
    case 'global':
      return true;
    case 'country':
      return scope.value !== null && country !== null && scope.value === country;
    case 'city':
    case 'queue':
    case 'own':
      return false;
  }
};

/** True for every ticket not on channel `safety`; a safety ticket only under a covering grant. */
export const safetyTicketVisible = (
  caseScopes: readonly Scope[],
  target: SafetyTicketTarget,
): boolean =>
  target.channel !== SAFETY_CHANNEL ||
  caseScopes.some((scope) => caseScopeCoversTicket(scope, target.country));

/** What the whole inbox rule reads of a ticket. */
export interface InboxTicketTarget extends SafetyTicketTarget {
  assignedAdminId: string | null;
}

/**
 * The inbox rule: a safety ticket under a covering `cases.read` grant only; any other ticket under
 * `support.tickets` in a scope covering it (global, the member's country, or `own` for the
 * assignee; the store's `inScope`).
 */
export const ticketVisible = (
  scopes: readonly Scope[],
  caseScopes: readonly Scope[],
  target: InboxTicketTarget,
  adminId: string,
): boolean =>
  target.channel === SAFETY_CHANNEL
    ? caseScopes.some((scope) => caseScopeCoversTicket(scope, target.country))
    : scopeAllows(
        scopes,
        { country: target.country, ownerAdminId: target.assignedAdminId },
        adminId,
      );

/** The permission an action on a ticket of `channel` is taken under (its audit row's key). */
export const ticketPermission = (channel: string): string =>
  channel === SAFETY_CHANNEL ? SAFETY_TICKET_PERMISSION : SUPPORT_TICKETS_PERMISSION;

/**
 * P-1236 (TRX-1010): the inbox rule for the admin stream's `tickets` events. An event goes out
 * under the ticket's permission (`ticketPermission`), so the permission says the channel: under
 * `cases.read` it is a safety ticket, matched by country only; under `support.tickets`, any other
 * ticket, by country or (`own`) its assignee. The event's scope is the ticket (`country`, `owner`
 * = assignee), read by `ticketVisible` itself with the admin's grants of that one permission.
 */
export const ticketStreamVisible = (
  scopes: readonly Scope[],
  target: { country?: string; owner?: string },
  adminId: string,
  permission: string,
): boolean => {
  if (permission !== SAFETY_TICKET_PERMISSION && permission !== SUPPORT_TICKETS_PERMISSION) {
    return false;
  }
  return ticketVisible(
    scopes,
    scopes,
    {
      channel: permission === SAFETY_TICKET_PERMISSION ? SAFETY_CHANNEL : 'other',
      country: target.country ?? null,
      assignedAdminId: target.owner ?? null,
    },
    adminId,
  );
};
