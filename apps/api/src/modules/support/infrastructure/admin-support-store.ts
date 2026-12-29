import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import {
  withAuditedAdminTx,
  type AuditContext,
  type QueueReassigner,
  type Scope,
} from '../../admin-access';
import type { AgentReply, SupportReplyAnnouncer } from '../application/reply-announcer';
import {
  noSupportStreamEvents,
  type SupportEventTicket,
  type SupportStreamEvents,
} from '../application/stream-events';
import {
  SAFETY_TICKET_PERMISSION,
  SUPPORT_TICKETS_PERMISSION,
  ticketPermission,
} from '../domain/safety-visibility';
import { caseScopesCoverSql, isSafetyChannelSql } from './safety-visibility-sql';

// The support inbox for staff (MOD-14-API-03, P-0546; ADM A27; MOD-14 plan §4.1, rules 5, 7–12;
// TRX-331). `support.tickets` is scoped `global` or `country` (0001): a ticket's country is its
// member's (`users.country`), so a contact's ticket is global-only and a ticket follows its member
// when they move; outside scope reads and writes answer 404 (MOD-01 rule 2). Every write is one
// admin transaction with its audit row (ADM A27's events). Ticket and message text is member PII:
// it is returned to staff and never logged or put in an audit row. A ticket on channel `safety` is
// trust and safety's (rule 10, P-0641, TRX-425): only a reader holding `cases.read` in a scope
// covering it sees it, and its audit rows carry that key; for anyone else it is absent from the
// queue and 404 on every route.

export interface AdminActor {
  context: AuditContext;
  adminId: string;
  /** The scopes `support.tickets` is held in (empty when not held: a trust-and-safety admin). */
  scopes: Scope[];
  /** The scopes `cases.read` is held in (empty when not held): who sees safety tickets. */
  caseScopes: Scope[];
}

/** What a read needs of the actor. */
export type AdminReader = Pick<AdminActor, 'adminId' | 'scopes' | 'caseScopes'>;

export interface AdminTicket {
  id: string;
  public_ref: string;
  member_id: string | null;
  contact_email_masked: string | null;
  channel: string;
  status: string;
  priority: number;
  topic_key: string | null;
  subject: string | null;
  assigned_admin_id: string | null;
  merged_into_id: string | null;
  last_member_message_at: string | null;
  reply_due_at: string | null;
  first_response_at: string | null;
  solved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminMessage {
  id: string;
  author_kind: 'member' | 'agent' | 'system' | 'visitor';
  author_admin_id: string | null;
  agent_display_name: string | null;
  body: string;
  quick_topic: string | null;
  is_internal_note: boolean;
  read_by_member_at: string | null;
  created_at: string;
}

/** The ticket member as a reply macro needs them (P-0761); nulls for a contact or a deleted member. */
export interface TicketMember {
  member_nickname: string | null;
  member_locale: 'en' | 'pcm' | 'fr' | null;
}

export interface QueueFilter {
  status?: string;
  assigned?: 'me' | 'none' | string;
  channel?: string;
  priority?: number;
  /** After this position: priority, created_at in microseconds, id. */
  after?: { priority: number; at: string; id: string };
}

export interface TicketChange {
  status?: string;
  priority?: number;
  assigned_admin_id?: string | null;
  topic_key?: string | null;
}

/** What escalating did to the ticket's case. */
export interface SupportEscalationCase {
  caseRef: string;
  /** The case had ended and went back to the queue. */
  reopened: boolean;
  /**
   * The case before this escalation; absent when the case is new. `decidedAt` is ISO 8601 UTC with
   * microseconds, as the audit log's other times.
   */
  previous?: { status: string; decision: string | null; decidedAt: string | null };
}

/**
 * Opens or reuses the ticket's trust-and-safety case (rule 10), in the escalation's transaction.
 * Production passes MOD-09's `supportTicketCases` (P-0552, GAP-MOD14-24 closed).
 */
export interface SupportEscalation {
  open(
    tx: Tx,
    input: { ticketId: string; memberId: string | null },
  ): Promise<SupportEscalationCase>;
}

/**
 * The default when no case path is passed: escalation answers 503 and writes nothing (GAP-MOD14-24,
 * coordinator 15 Dec 2026). Kept for stores built without MOD-09 (coordinator, 16 Dec 2026).
 */
export const unwiredSupportEscalation: SupportEscalation = {
  open: () => Promise.reject(new ProblemError('dependency_unavailable')),
};

export interface AdminSupportStore {
  /** At most `limit` + 1 rows, each with its `position` for the next page. */
  queue(
    actor: AdminReader,
    filter: QueueFilter,
    limit: number,
  ): Promise<(AdminTicket & { position: string })[]>;
  /**
   * The ticket, its member's nickname and locale (P-0761), its messages (notes included) and its
   * version; null when absent or out of scope.
   */
  detail(
    actor: AdminReader,
    id: string,
  ): Promise<{
    ticket: AdminTicket;
    member: TicketMember;
    messages: AdminMessage[];
    version: string;
  } | null>;
  reply(actor: AdminActor, id: string, body: string): Promise<AdminMessage>;
  note(actor: AdminActor, id: string, body: string): Promise<AdminMessage>;
  patch(
    actor: AdminActor,
    id: string,
    version: string,
    change: TicketChange,
  ): Promise<{ ticket: AdminTicket; version: string }>;
  merge(actor: AdminActor, id: string, targetId: string): Promise<AdminTicket>;
  escalate(actor: AdminActor, id: string): Promise<{ case_ref: string }>;
}

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const micros = (column: SQL) => sql`((extract(epoch FROM ${column}) * 1000000)::bigint)::text`;

/** The scope condition on a ticket row `t` joined to its member `u` (MOD-01 rule 2). */
const inScope = (scopes: readonly Scope[], adminId: string): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    if (scope.kind === 'global') return sql`true`;
    if (scope.kind === 'country' && scope.value) parts.push(sql`u.country = ${scope.value}`);
    if (scope.kind === 'own') parts.push(sql`t.assigned_admin_id = ${adminId}::uuid`);
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

/**
 * The rows the actor may see (`ticketVisible`, `domain/safety-visibility.ts`): a safety ticket
 * under a covering `cases.read` scope only; any other under `support.tickets`' scope. So an admin
 * holding `cases.read` alone (trust and safety) sees safety tickets only, and one holding
 * `support.tickets` alone sees none (GAP-MOD14-53). Every admin read of `support_tickets` here goes
 * through this, in the WHERE, so a hidden ticket is never counted, paged over or locked.
 */
const visibleTo = (actor: AdminReader): SQL => sql`(
  (${isSafetyChannelSql(sql`t.channel`)} AND ${caseScopesCoverSql(actor.caseScopes, sql`u.country`)})
  OR (NOT ${isSafetyChannelSql(sql`t.channel`)} AND ${inScope(actor.scopes, actor.adminId)}))`;

/**
 * Whether `assignee` (an id) is an active admin who could open the ticket row `t` joined to its
 * member `u`: for a safety ticket, `cases.read` in a scope covering it (with or without
 * `support.tickets`, P-0641); for any other, `support.tickets` in a scope covering it. Covering is
 * global, or the member's country; a contact's ticket is global-only (TRX-331, coordinator 15 Dec
 * 2026). A ticket given to someone who cannot open it would be stuck, and would show a member to
 * an admin outside their scope.
 */
const coveredBy = (assignee: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM v_admin_effective_permissions p JOIN admin_users a ON a.id = p.admin_id
   WHERE p.admin_id = ${assignee} AND a.status = 'active'
     AND p.permission_key = CASE WHEN ${isSafetyChannelSql(sql`t.channel`)}
                                 THEN ${SAFETY_TICKET_PERMISSION} ELSE ${SUPPORT_TICKETS_PERMISSION} END
     AND (p.scope_kind = 'global'
          OR (p.scope_kind = 'country' AND u.id IS NOT NULL AND p.scope_value = u.country)))`;

const TICKET_COLUMNS = sql`
  t.id::text AS id, t.public_ref, t.user_id::text AS member_id,
  CASE WHEN t.contact_email IS NULL THEN NULL
       ELSE left(t.contact_email::text, 1) || '***@' || split_part(t.contact_email::text, '@', 2)
  END AS contact_email_masked,
  t.channel::text AS channel, t.status::text AS status, t.priority::int AS priority, t.topic_key,
  t.subject, t.assigned_admin_id::text AS assigned_admin_id, t.merged_into_id::text AS merged_into_id,
  ${iso(sql`(SELECT max(m.created_at) FROM support_messages m
              WHERE m.ticket_id = t.id
                AND m.author_kind IN ('member', 'visitor'))`)} AS last_member_message_at,
  ${iso(sql`t.reply_due_at`)} AS reply_due_at, ${iso(sql`t.first_response_at`)} AS first_response_at,
  ${iso(sql`t.solved_at`)} AS solved_at, ${iso(sql`t.created_at`)} AS created_at,
  ${iso(sql`t.updated_at`)} AS updated_at`;

const MESSAGE_COLUMNS = sql`
  m.id::text AS id, m.author_kind::text AS author_kind, m.author_admin_id::text AS author_admin_id,
  CASE WHEN m.author_kind = 'agent' THEN a.display_name END AS agent_display_name, m.body,
  m.quick_topic, m.is_internal_note, ${iso(sql`m.read_by_member_at`)} AS read_by_member_at,
  ${iso(sql`m.created_at`)} AS created_at`;

type Exec = Pick<Tx, 'execute'>;

/**
 * The ticket within scope, locked when `lock`; null when absent, out of scope or a safety ticket
 * the actor may not see (each the same 404).
 */
const ticketIn = async (tx: Exec, actor: AdminReader, id: string, lock = false) => {
  const [row] = (await tx.execute(sql`
    SELECT ${TICKET_COLUMNS}, ${micros(sql`t.updated_at`)} AS version,
           u.country::text AS member_country
      FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id
     WHERE t.id = ${id}::uuid AND ${visibleTo(actor)}
     ${lock ? sql`FOR UPDATE OF t` : sql``}`)) as unknown as Locked[];
  return row ?? null;
};

/** A ticket as `ticketIn` reads it: its version and its member's country (P-1202), never returned. */
type Locked = AdminTicket & { version: string; member_country: string | null };

/** The ticket as the admin stream's events name it (P-1202). */
const eventTicket = (ticket: Locked): SupportEventTicket => ({
  id: ticket.id,
  channel: ticket.channel,
  country: ticket.member_country,
  assignedAdminId: ticket.assigned_admin_id,
});

const messageOf = async (tx: Exec, id: string) => {
  const [row] = (await tx.execute(sql`
    SELECT ${MESSAGE_COLUMNS} FROM support_messages m
      LEFT JOIN admin_users a ON a.id = m.author_admin_id
     WHERE m.id = ${id}::uuid`)) as unknown as AdminMessage[];
  return row!;
};

const strip = ({ version: _version, member_country: _country, ...ticket }: Locked) => ticket;

export const postgresAdminSupportStore = (
  database: Database,
  deps: {
    announcer: SupportReplyAnnouncer;
    escalation?: SupportEscalation;
    /** P-1202: the admin stream's support events, sent after each commit. */
    events?: SupportStreamEvents;
  },
): AdminSupportStore => {
  const escalation = deps.escalation ?? unwiredSupportEscalation;
  const events = deps.events ?? noSupportStreamEvents;
  const write = <T>(
    actor: AdminActor,
    fn: (tx: Tx, audit: Parameters<Parameters<typeof withAuditedAdminTx>[2]>[1]) => Promise<T>,
  ) => withAuditedAdminTx(database, actor.context, fn);
  const open = async (tx: Tx, actor: AdminActor, id: string) => {
    const ticket = await ticketIn(tx, actor, id, true);
    if (!ticket) throw new ProblemError('not_found');
    return ticket;
  };

  return {
    async queue(actor, filter, limit) {
      const assigned =
        filter.assigned === 'me'
          ? sql`AND t.assigned_admin_id = ${actor.adminId}::uuid`
          : filter.assigned === 'none'
            ? sql`AND t.assigned_admin_id IS NULL`
            : filter.assigned
              ? sql`AND t.assigned_admin_id = ${filter.assigned}::uuid`
              : sql``;
      const after = filter.after
        ? sql`AND (-t.priority, t.created_at, t.id) >
                 (${-filter.after.priority}::int,
                  timestamptz 'epoch' + ${filter.after.at}::bigint * interval '1 microsecond',
                  ${filter.after.id}::uuid)`
        : sql``;
      return (await database.db.execute(sql`
        SELECT ${TICKET_COLUMNS},
               t.priority::text || ':' || ${micros(sql`t.created_at`)} AS position
          FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id
         WHERE ${visibleTo(actor)}
           ${filter.status ? sql`AND t.status::text = ${filter.status}` : sql``}
           ${filter.channel ? sql`AND t.channel::text = ${filter.channel}` : sql``}
           ${filter.priority ? sql`AND t.priority = ${filter.priority}` : sql``}
           ${assigned} ${after}
         ORDER BY t.priority DESC, t.created_at, t.id
         LIMIT ${limit + 1}`)) as unknown as (AdminTicket & { position: string })[];
    },

    async detail(actor, id) {
      const ticket = await ticketIn(database.db, actor, id);
      if (!ticket) return null;
      const messages = (await database.db.execute(sql`
        SELECT ${MESSAGE_COLUMNS} FROM support_messages m
          LEFT JOIN admin_users a ON a.id = m.author_admin_id
         WHERE m.ticket_id = ${id}::uuid ORDER BY m.created_at, m.id`)) as unknown as AdminMessage[];
      // P-0761: read only for a ticket already within the actor's scope (ticketIn above); a
      // deleted member gives nothing, as list_my_blocks and the hidden list do.
      const [member] = ticket.member_id
        ? ((await database.db.execute(sql`
            SELECT member_profile.nickname AS member_nickname, u.locale::text AS member_locale
              FROM users u LEFT JOIN profiles member_profile ON member_profile.user_id = u.id
             WHERE u.id = ${ticket.member_id}::uuid
               AND u.status <> 'deleted' AND u.deleted_at IS NULL`)) as unknown as TicketMember[])
        : [];
      return {
        ticket: strip(ticket),
        member: member ?? { member_nickname: null, member_locale: null },
        messages,
        version: ticket.version,
      };
    },

    async reply(actor, id, body) {
      let announce: AgentReply | null = null;
      let replied: Locked | null = null;
      const message = await write(actor, async (tx, audit) => {
        const ticket = await open(tx, actor, id);
        replied = ticket;
        if (ticket.status === 'closed' || ticket.merged_into_id)
          throw new ProblemError('ticket_closed');
        const [row] = (await tx.execute(sql`
          INSERT INTO support_messages (ticket_id, author_kind, author_admin_id, body)
          VALUES (${id}::uuid, 'agent', ${actor.adminId}::uuid, ${body})
          RETURNING id::text AS id`)) as unknown as { id: string }[];
        // Rule 4: the first reply; rule 8: the ticket now waits for the member.
        await tx.execute(sql`
          UPDATE support_tickets
             SET status = 'pending_member', first_response_at = COALESCE(first_response_at, now())
           WHERE id = ${id}::uuid`);
        await audit({
          action: 'support.reply',
          targetType: 'support_tickets',
          permissionKey: ticketPermission(ticket.channel),
          targetId: id,
          before: { status: ticket.status },
          after: { status: 'pending_member', message_id: row!.id },
          plain: ['status', 'message_id'],
        });
        const message = await messageOf(tx, row!.id);
        if (ticket.member_id) {
          announce = {
            memberId: ticket.member_id,
            ticketId: id,
            messageId: message.id,
            agentDisplayName: message.agent_display_name,
            createdAt: message.created_at,
          };
          await deps.announcer.inTransaction(tx, announce);
        }
        return message;
      });
      if (announce) await deps.announcer.afterCommit(announce);
      const ticket = replied as Locked | null;
      if (ticket) {
        await events.messageNew(eventTicket(ticket), message.id, 'agent');
        // Rule 8: the ticket now waits for the member.
        if (ticket.status !== 'pending_member') await events.queueChanged(eventTicket(ticket));
      }
      return message;
    },

    async note(actor, id, body) {
      let noted: Locked | null = null;
      const message = await write(actor, async (tx, audit) => {
        const ticket = await open(tx, actor, id);
        noted = ticket;
        const [row] = (await tx.execute(sql`
          INSERT INTO support_messages (ticket_id, author_kind, author_admin_id, body, is_internal_note)
          VALUES (${id}::uuid, 'agent', ${actor.adminId}::uuid, ${body}, true)
          RETURNING id::text AS id`)) as unknown as { id: string }[];
        await audit({
          action: 'support.note',
          targetType: 'support_tickets',
          permissionKey: ticketPermission(ticket.channel),
          targetId: id,
          after: { message_id: row!.id },
          plain: ['message_id'],
        });
        return messageOf(tx, row!.id);
      });
      // Only to holders of the ticket's own permission, as every support event (rule 5).
      const ticket = noted as Locked | null;
      if (ticket) await events.messageNew(eventTicket(ticket), message.id, 'note');
      return message;
    },

    async patch(actor, id, version, change) {
      const changed = (ticket: AdminTicket): Record<string, unknown> => {
        const diff: Record<string, unknown> = {};
        if (change.status !== undefined && change.status !== ticket.status)
          diff.status = change.status;
        if (change.priority !== undefined && change.priority !== ticket.priority) {
          diff.priority = change.priority;
        }
        if (change.topic_key !== undefined && change.topic_key !== ticket.topic_key) {
          diff.topic_key = change.topic_key;
        }
        if (
          change.assigned_admin_id !== undefined &&
          change.assigned_admin_id !== ticket.assigned_admin_id
        ) {
          diff.assigned_admin_id = change.assigned_admin_id;
        }
        return diff;
      };
      // Nothing to change: the ticket as it stands, with no write and no audit row.
      const current = await ticketIn(database.db, actor, id);
      if (!current) throw new ProblemError('not_found');
      if (current.version !== version) throw new ProblemError('precondition_failed');
      // A merged ticket's history lives on its target: it never reopens (rule 9).
      if (current.merged_into_id) throw new ProblemError('ticket_closed');
      if (Object.keys(changed(current)).length === 0) {
        return { ticket: strip(current), version: current.version };
      }
      let patched: { ticket: Locked; diff: Record<string, unknown> } | null = null;
      const result = await write(actor, async (tx, audit) => {
        const ticket = await open(tx, actor, id);
        if (ticket.version !== version) throw new ProblemError('precondition_failed');
        if (ticket.merged_into_id) throw new ProblemError('ticket_closed');
        const diff = changed(ticket);
        patched = { ticket, diff };
        if (typeof diff.assigned_admin_id === 'string') {
          const [assignee] = (await tx.execute(sql`
            SELECT EXISTS (SELECT 1 FROM admin_users
                            WHERE id = ${diff.assigned_admin_id}::uuid AND status = 'active') AS active,
                   ${coveredBy(sql`${diff.assigned_admin_id}::uuid`)} AS covers
              FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id
             WHERE t.id = ${id}::uuid`)) as unknown as { active: boolean; covers: boolean }[];
          if (!assignee?.active) {
            throw new ProblemError('validation', {
              errors: [
                { path: 'assigned_admin_id', code: 'not_allowed', message: 'Not an active admin' },
              ],
            });
          }
          if (!assignee.covers) {
            throw new ProblemError('validation', {
              errors: [
                {
                  path: 'assigned_admin_id',
                  code: 'not_allowed',
                  message: 'Out of scope: the admin cannot open this ticket',
                },
              ],
            });
          }
        }
        const sets: SQL[] = [];
        if ('status' in diff) {
          sets.push(sql`status = ${diff.status}::ticket_status_t`);
          if (diff.status === 'solved') sets.push(sql`solved_at = now()`);
        }
        if ('priority' in diff) sets.push(sql`priority = ${diff.priority}::smallint`);
        if ('topic_key' in diff) sets.push(sql`topic_key = ${diff.topic_key}`);
        if ('assigned_admin_id' in diff) {
          sets.push(sql`assigned_admin_id = ${diff.assigned_admin_id}::uuid`);
        }
        await tx.execute(
          sql`UPDATE support_tickets SET ${sql.join(sets, sql`, `)} WHERE id = ${id}::uuid`,
        );
        // ADM A27's events: the assignee as `support.assign`; status, priority and topic as
        // `support.status.update` (GAP-MOD14-25).
        // The audit writer masks any field named like a key, so the topic is recorded as `topic`.
        const named = (k: string) => (k === 'topic_key' ? 'topic' : k);
        const of = (keys: string[], from: Record<string, unknown>) =>
          Object.fromEntries(keys.filter((k) => k in diff).map((k) => [named(k), from[k]]));
        const statusKeys = ['status', 'priority', 'topic_key'];
        if (statusKeys.some((k) => k in diff)) {
          await audit({
            action: 'support.status.update',
            targetType: 'support_tickets',
            permissionKey: ticketPermission(ticket.channel),
            targetId: id,
            before: of(statusKeys, ticket as unknown as Record<string, unknown>),
            after: of(statusKeys, diff),
            plain: ['status', 'priority', 'topic'],
          });
        }
        if ('assigned_admin_id' in diff) {
          await audit({
            action: 'support.assign',
            targetType: 'support_tickets',
            permissionKey: ticketPermission(ticket.channel),
            targetId: id,
            before: { assigned_admin_id: ticket.assigned_admin_id },
            after: { assigned_admin_id: diff.assigned_admin_id },
            plain: ['assigned_admin_id'],
          });
        }
        const now = (await ticketIn(tx, actor, id))!;
        return { ticket: strip(now), version: now.version };
      });
      const done = patched as { ticket: Locked; diff: Record<string, unknown> } | null;
      if (done) {
        const target = eventTicket(done.ticket);
        if ('assigned_admin_id' in done.diff) {
          await events.ticketAssigned(
            target,
            (done.diff.assigned_admin_id as string | null) ?? null,
          );
        }
        if ('status' in done.diff) await events.queueChanged(target);
      }
      return result;
    },

    async merge(actor, id, targetId) {
      let merged: Locked | null = null;
      const target = await write(actor, async (tx, audit) => {
        if (id === targetId) {
          throw new ProblemError('validation', {
            errors: [
              { path: 'target_id', code: 'self', message: 'A ticket cannot merge into itself' },
            ],
          });
        }
        // Lock both in id order, so two merges never wait on each other.
        const [first, second] = [id, targetId].sort();
        const a = await ticketIn(tx, actor, first!, true);
        const b = await ticketIn(tx, actor, second!, true);
        // Each side by its own id: a side `ticketIn` did not return (missing, out of scope, or a
        // safety ticket the actor may not see) stays null and answers 404, never stood in for by
        // the other side (P-0641: the old `a?.id === id ? a : b` made both sides the visible one).
        const source = [a, b].find((row) => row?.id === id) ?? null;
        const target = [a, b].find((row) => row?.id === targetId) ?? null;
        if (!source || !target) throw new ProblemError('not_found');
        // Rule 9: the same member (or the same contact address).
        const [same] = (await tx.execute(sql`
          SELECT (s.user_id IS NOT DISTINCT FROM t.user_id
                  AND (s.user_id IS NOT NULL OR s.contact_email = t.contact_email)) AS ok
            FROM support_tickets s, support_tickets t
           WHERE s.id = ${id}::uuid AND t.id = ${targetId}::uuid`)) as unknown as { ok: boolean }[];
        if (!same?.ok) {
          throw new ProblemError('validation', {
            errors: [{ path: 'target_id', code: 'not_allowed', message: 'Not the same member' }],
          });
        }
        if (source.merged_into_id || target.merged_into_id || target.status === 'closed') {
          throw new ProblemError('ticket_closed');
        }
        await tx.execute(sql`
          UPDATE support_tickets SET merged_into_id = ${targetId}::uuid, status = 'closed'
           WHERE id = ${id}::uuid`);
        await audit({
          action: 'support.merge',
          targetType: 'support_tickets',
          // A merge touching a safety ticket on either side is trust and safety's (P-0641).
          permissionKey: ticketPermission(
            target.channel === 'safety' ? target.channel : source.channel,
          ),
          targetId: id,
          before: { merged_into_id: null, status: source.status },
          after: { merged_into_id: targetId, status: 'closed' },
          plain: ['merged_into_id', 'status'],
        });
        merged = source;
        return strip((await ticketIn(tx, actor, targetId))!);
      });
      // The source closed (rule 9): the queue's counts moved.
      const source = merged as Locked | null;
      if (source) await events.queueChanged(eventTicket(source));
      return target;
    },

    escalate: (actor, id) =>
      write(actor, async (tx, audit) => {
        const ticket = await open(tx, actor, id);
        const opened = await escalation.open(tx, { ticketId: id, memberId: ticket.member_id });
        const caseRef = opened.caseRef;
        // One row per escalation (coordinator, 16 Dec 2026): the case's status, decision and
        // decision time before, when it had one (a reopen clears the last two on the case, so this
        // row keeps them), and whether it went back to the queue.
        await audit({
          action: 'support.escalate',
          targetType: 'support_tickets',
          permissionKey: ticketPermission(ticket.channel),
          targetId: id,
          before: opened.previous
            ? {
                case_status: opened.previous.status,
                decision: opened.previous.decision,
                decided_at: opened.previous.decidedAt,
              }
            : null,
          after: { case_ref: caseRef, case_reopened: opened.reopened },
          plain: ['case_ref', 'case_status', 'case_reopened', 'decision', 'decided_at'],
        });
        return { case_ref: caseRef };
      }),
  };
};

/**
 * The `support_ticket` reassigner (MOD-01 rule 41, GAP-MOD01-31): a deactivated admin's open
 * tickets go back to the queue, or to the admin the requester picked; a ticket that admin's
 * `support.tickets` scope does not cover goes back to the queue instead (TRX-331).
 */
export const supportTicketReassigner: QueueReassigner = {
  kind: 'support_ticket',
  async reassign(tx, { adminId, reassignTo }) {
    const to = reassignTo
      ? sql`CASE WHEN ${coveredBy(sql`${reassignTo}::uuid`)} THEN ${reassignTo}::uuid END`
      : sql`NULL::uuid`;
    const rows = (await tx.execute(sql`
      UPDATE support_tickets t SET assigned_admin_id = ${to}
        FROM support_tickets s LEFT JOIN users u ON u.id = s.user_id
       WHERE s.id = t.id AND t.assigned_admin_id = ${adminId}::uuid
         AND t.status NOT IN ('solved', 'closed')
      RETURNING t.id`)) as unknown as unknown[];
    return rows.length;
  },
};

/**
 * P-1202: a ticket's channel and its member's country, for the admin stream's events on a member's
 * own message (`withSupportStreamEvents`); read on the admin pool, after the member's commit. Null
 * when the ticket is gone.
 */
export const postgresSupportEventTicket =
  (database: Database) =>
  async (ticketId: string): Promise<SupportEventTicket | null> => {
    const [row] = (await database.db.execute(sql`
      SELECT t.id::text AS id, t.channel::text AS channel, u.country::text AS country,
             t.assigned_admin_id::text AS "assignedAdminId"
        FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id
       WHERE t.id = ${ticketId}::uuid`)) as unknown as SupportEventTicket[];
    return row ?? null;
  };
