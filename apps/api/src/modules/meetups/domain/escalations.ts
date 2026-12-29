import { ProblemError } from '../../../platform/errors';
import { scopeAllows, type Scope } from '../../admin-access';

// A15, the safety desk (MOD-13-API-09, P-0587; plan §3.2, rules 23, 30; TRX-026; coordinator,
// 15 Dec 2026): the queue order, the admin's scope over an escalation and the rules of one
// timeline step.

export const ESCALATION_PERMISSION = 'safety.escalations';
/** The value of a `queue` grant of `safety.escalations` that covers every escalation. */
export const SAFETY_DESK_QUEUE = 'safety_desk';

/** What an escalation offers the admin's scopes: the member's country and city, its assignee. */
export interface EscalationScopeTarget {
  country: string | null;
  city: string | null;
  assignedAdminId: string | null;
}

/**
 * A15's scope rule for one escalation (MOD-01 rule 2): the member's country or city, a `queue`
 * grant of the safety desk (every escalation), or `own` for its assignee. The SQL twin for lists
 * is `escalationScopeCondition`; the admin stream's `escalations` events use it too (P-1236).
 */
export const escalationInScope = (
  scopes: readonly Scope[],
  target: EscalationScopeTarget,
  adminId: string,
): boolean =>
  scopeAllows(
    scopes,
    {
      country: target.country,
      city: target.city,
      queue: SAFETY_DESK_QUEUE,
      ownerAdminId: target.assignedAdminId,
    },
    adminId,
  );

/** P-1236 (TRX-1010): the stream's `escalations` events; the scope is the escalation. */
export const escalationStreamVisible = (
  scopes: readonly Scope[],
  target: { country?: string; city?: string; owner?: string },
  adminId: string,
): boolean =>
  escalationInScope(
    scopes,
    {
      country: target.country ?? null,
      city: target.city ?? null,
      assignedAdminId: target.owner ?? null,
    },
    adminId,
  );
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
    const v: unknown[] | null = Array.isArray(parsed.v) ? (parsed.v as unknown[]) : null;
    if (
      parsed.l === LIST &&
      v !== null &&
      v.length === 4 &&
      (v[0] === 0 || v[0] === 1) &&
      (v[1] === 0 || v[1] === 1) &&
      typeof v[2] === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v[2]) &&
      typeof v[3] === 'string' &&
      /^[0-9a-f-]{36}$/.test(v[3])
    ) {
      return { closed: v[0] as 0 | 1, urgent: v[1] as 0 | 1, createdAt: v[2], id: v[3] };
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', { detail: 'The cursor does not belong to this list' });
};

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
