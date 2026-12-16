import { sql, type SQL } from 'drizzle-orm';
import type { Scope } from '../../admin-access';
import { ProblemError } from '../../../platform/errors';

// A15, the safety desk (MOD-13-API-09, P-0587; plan §3.2, rules 23, 30; TRX-026; coordinator,
// 15 Dec 2026): the queue order, the admin's scope over an escalation and the rules of one
// timeline step.

export const ESCALATION_PERMISSION = 'safety.escalations';
/** The value of a `queue` grant of `safety.escalations` that covers every escalation. */
export const SAFETY_DESK_QUEUE = 'safety_desk';
/** Kinds the desk sees first (plan §3.2): someone asked for help now. */
export const URGENT_KINDS = ['need_help', 'emergency_call'] as const;
/** Statuses after which nothing more is written (rule 23; the contract's 409). */
export const CLOSED_STATUSES = ['resolved', 'false_alarm'] as const;

export const isClosed = (status: string): boolean =>
  (CLOSED_STATUSES as readonly string[]).includes(status);

/**
 * The queue's keyset: open work first (anything not resolved or a false alarm), then the urgent
 * kinds, then the oldest, then the id. Every part ascends, so `(…) > (…)` pages it. `createdAt`
 * is to the microsecond, as PostgreSQL keeps it: a millisecond would repeat a row across pages.
 */
export interface QueueKey {
  closed: number;
  urgent: number;
  createdAt: string;
  id: string;
}

const LIST = 'escalations';

export const encodeQueueCursor = (key: QueueKey): string =>
  Buffer.from(
    JSON.stringify({ l: LIST, v: [key.closed, key.urgent, key.createdAt, key.id] }),
  ).toString('base64url');

export const decodeQueueCursor = (cursor: string): QueueKey => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    const v = parsed.v;
    if (
      parsed.l === LIST &&
      Array.isArray(v) &&
      v.length === 4 &&
      (v[0] === 0 || v[0] === 1) &&
      (v[1] === 0 || v[1] === 1) &&
      typeof v[2] === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v[2]) &&
      typeof v[3] === 'string' &&
      /^[0-9a-f-]{36}$/.test(v[3])
    ) {
      return { closed: v[0], urgent: v[1], createdAt: v[2], id: v[3] };
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', { detail: 'The cursor does not belong to this list' });
};

/** What an escalation offers the admin's scopes: the member's country and city (P-0587, 3). */
export interface EscalationScopeColumns {
  country: SQL;
  cityId: SQL;
  assignedAdminId: SQL;
}

/**
 * The SQL condition that keeps a list to the admin's scopes of `safety.escalations` (MOD-01 rule
 * 2): `country` and `city` are the member's; a `queue` grant of `safety_desk` covers every
 * escalation; `own` (not offered for this permission) would be the assigned admin. No scope:
 * nothing.
 */
export const escalationScopeCondition = (
  scopes: readonly Scope[],
  adminId: string,
  columns: EscalationScopeColumns,
): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    switch (scope.kind) {
      case 'global':
        return sql`true`;
      case 'country':
        if (scope.value) parts.push(sql`${columns.country} = ${scope.value}`);
        break;
      case 'city':
        if (scope.value) parts.push(sql`${columns.cityId}::text = ${scope.value}`);
        break;
      case 'queue':
        if (scope.value === SAFETY_DESK_QUEUE) return sql`true`;
        break;
      case 'own':
        parts.push(sql`${columns.assignedAdminId} = ${adminId}::uuid`);
        break;
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

/**
 * True when `assignee` is an active admin whose `safety.escalations` scope covers the escalation
 * (as support tickets do, #540; coordinator, 16 Dec 2026): global, the member's country or city,
 * or the `safety_desk` queue. Reads `v_admin_effective_permissions` (live roles only); its aliases
 * (`ep`, `ea`) leave the caller's `p` and `u` free.
 */
export const escalationCoveredBy = (
  assignee: SQL,
  columns: { country: SQL; cityId: SQL },
): SQL => sql`EXISTS (
  SELECT 1 FROM v_admin_effective_permissions ep JOIN admin_users ea ON ea.id = ep.admin_id
   WHERE ep.admin_id = ${assignee} AND ea.status = 'active'
     AND ep.permission_key = ${ESCALATION_PERMISSION}
     AND (ep.scope_kind = 'global'
          OR (ep.scope_kind = 'country' AND ep.scope_value = ${columns.country})
          OR (ep.scope_kind = 'city' AND ep.scope_value = ${columns.cityId}::text)
          OR (ep.scope_kind = 'queue' AND ep.scope_value = ${SAFETY_DESK_QUEUE})))`;

/** The status a step moves the escalation to, or null when it does not (a note). */
export const statusAfterStep = (kind: string): string | null => {
  switch (kind) {
    case 'contacted_member':
    case 'contacted_authorities':
    case 'resolved':
    case 'false_alarm':
      return kind;
    default:
      return null;
  }
};
