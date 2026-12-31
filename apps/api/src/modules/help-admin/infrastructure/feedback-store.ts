import type { Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type Scope } from '../../admin-access';
import type { HelpAdminActor } from './help-admin-store';

// Member feedback for staff (MOD-14-API-04, P-0572; ADM A27 "Feedback"; MOD-14 plan §4.1;
// coordinator, 15 Dec 2026, ruling 6). Read under `support.tickets`, scoped as the support inbox
// is: a country-scoped admin sees feedback from members whose `users.country` is in scope; a global
// admin sees all, including feedback whose member is gone (`user_id` set null). A member is named
// by id only, never by name, email or phone. The weeks are ISO weeks (UTC) under the same filters.

export interface FeedbackItem {
  id: string;
  member_id: string | null;
  rating: number;
  text: string | null;
  screen_code: string | null;
  platform: 'ios' | 'android' | 'web' | null;
  app_version: string | null;
  created_at: string;
  /** P-1323: the support ticket opened from it, or null. */
  ticket_id: string | null;
}

export interface FeedbackWeek {
  week: string;
  week_start: string;
  count: number;
  average_rating: number;
}

export interface FeedbackFilter {
  rating?: number;
  screen?: string;
  platform?: 'ios' | 'android' | 'web';
  version?: string;
  from?: string;
  to?: string;
  /** After this position: `created_at` in microseconds, then the id (newest first). */
  after?: { at: string; id: string };
}

export interface FeedbackStore {
  /** At most `limit` + 1 rows, each with its `position` for the next page. */
  list(
    scopes: readonly Scope[],
    filter: FeedbackFilter,
    limit: number,
  ): Promise<(FeedbackItem & { position: string })[]>;
  weekly(scopes: readonly Scope[], filter: FeedbackFilter): Promise<FeedbackWeek[]>;
  /**
   * P-1323 (GAP-MOD14-43, [ADM A27] "Create ticket from feedback"): opens a `feedback` ticket for
   * the row's member, in one audited transaction. 404 outside the scopes; 409 `already_requested`
   * once the row has a ticket; 409 `illegal_state` when its member is gone.
   */
  openTicket(
    actor: HelpAdminActor,
    scopes: readonly Scope[],
    feedbackId: string,
  ): Promise<{ ticket_id: string }>;
}

/** The subject of a ticket opened from feedback: an identifier for staff, never shown to members. */
export const feedbackTicketSubject = (rating: number, screen: string | null) =>
  `Feedback ${rating}/5${screen ? ` · ${screen}` : ''}`.slice(0, 140);

/** The scope condition on a feedback row `f` joined to its member `u` (MOD-01 rule 2). */
export const feedbackInScope = (scopes: readonly Scope[]): SQL => {
  const countries: SQL[] = [];
  for (const scope of scopes) {
    if (scope.kind === 'global') return sql`true`;
    if (scope.kind === 'country' && scope.value) countries.push(sql`u.country = ${scope.value}`);
  }
  return countries.length === 0 ? sql`false` : sql`(${sql.join(countries, sql` OR `)})`;
};

const where = (scopes: readonly Scope[], filter: FeedbackFilter): SQL => sql`
  ${feedbackInScope(scopes)}
  ${filter.rating ? sql`AND f.rating = ${filter.rating}::smallint` : sql``}
  ${filter.screen ? sql`AND f.screen_code = ${filter.screen}` : sql``}
  ${filter.platform ? sql`AND f.platform = ${filter.platform}::platform_t` : sql``}
  ${filter.version ? sql`AND f.app_version = ${filter.version}` : sql``}
  ${filter.from ? sql`AND f.created_at >= ${filter.from}::timestamptz` : sql``}
  ${filter.to ? sql`AND f.created_at < ${filter.to}::timestamptz` : sql``}`;

export const postgresFeedbackStore = (database: Database): FeedbackStore => ({
  list: async (scopes, filter, limit) => {
    const after = filter.after
      ? sql`AND (f.created_at, f.id) <
               (timestamptz 'epoch' + ${filter.after.at}::bigint * interval '1 microsecond',
                ${filter.after.id}::uuid)`
      : sql``;
    return (await database.db.execute(sql`
      SELECT f.id::text AS id, f.user_id::text AS member_id, f.rating::int AS rating, f.text,
             f.screen_code, f.platform::text AS platform, f.app_version,
             to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
             f.ticket_id::text AS ticket_id,
             ((extract(epoch FROM f.created_at) * 1000000)::bigint)::text AS position
        FROM feedback f LEFT JOIN users u ON u.id = f.user_id
       WHERE ${where(scopes, filter)} ${after}
       ORDER BY f.created_at DESC, f.id DESC
       LIMIT ${limit + 1}`)) as unknown as (FeedbackItem & { position: string })[];
  },

  weekly: async (scopes, filter) =>
    (await database.db.execute(sql`
      SELECT to_char(w.week_start, 'IYYY-"W"IW') AS week,
             to_char(w.week_start, 'YYYY-MM-DD') AS week_start,
             w.count, w.average_rating
        FROM (SELECT date_trunc('week', f.created_at AT TIME ZONE 'UTC') AS week_start,
                     count(*)::int AS count, round(avg(f.rating), 2)::float8 AS average_rating
                FROM feedback f LEFT JOIN users u ON u.id = f.user_id
               WHERE ${where(scopes, filter)}
               GROUP BY 1) w
       ORDER BY w.week_start`)) as unknown as FeedbackWeek[],

  openTicket: (actor, scopes, feedbackId) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const [row] = (await tx.execute(sql`
        SELECT f.user_id::text AS member_id, f.rating::int AS rating, f.text, f.screen_code,
               f.ticket_id::text AS ticket_id
          FROM feedback f LEFT JOIN users u ON u.id = f.user_id
         WHERE f.id = ${feedbackId}::uuid AND ${feedbackInScope(scopes)}
           FOR UPDATE OF f`)) as unknown as {
        member_id: string | null;
        rating: number;
        text: string | null;
        screen_code: string | null;
        ticket_id: string | null;
      }[];
      if (!row) throw new ProblemError('not_found');
      if (row.ticket_id) throw new ProblemError('already_requested');
      // A ticket names a member or a contact address; feedback keeps neither once its member is gone.
      if (!row.member_id) throw new ProblemError('illegal_state');
      // As a member's new ticket (0143, rule 8): waiting for an agent, due
      // `support.first_response_hours` from now (none while the key is unset).
      const [ticket] = (await tx.execute(sql`
        INSERT INTO support_tickets (user_id, channel, subject, status, reply_due_at)
        VALUES (${row.member_id}::uuid, 'feedback', ${feedbackTicketSubject(row.rating, row.screen_code)},
                'pending_agent',
                (SELECT now() + make_interval(hours => (rc.value #>> '{}')::int)
                   FROM remote_config rc WHERE rc.key = 'support.first_response_hours'))
        RETURNING id::text AS id`)) as unknown as { id: string }[];
      const ticketId = ticket!.id;
      if (row.text?.trim()) {
        await tx.execute(sql`
          INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body)
          VALUES (${ticketId}::uuid, 'member', ${row.member_id}::uuid, ${row.text})`);
      }
      await tx.execute(sql`
        UPDATE feedback SET ticket_id = ${ticketId}::uuid WHERE id = ${feedbackId}::uuid`);
      await audit({
        action: 'support.ticket_from_feedback',
        targetType: 'feedback',
        permissionKey: actor.permission,
        targetId: feedbackId,
        before: { ticket_id: null },
        after: { ticket_id: ticketId },
        plain: ['ticket_id'],
      });
      return { ticket_id: ticketId };
    }),
});
