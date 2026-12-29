import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';

// Member support (MOD-14-API-02, P-0544; MOD-14 plan §4.1, rules 4–8; TRX-329). Every write and
// the message read go through 0143's definers, as the member, in a member transaction; the ticket
// list reads under 0139's row policy (the member's own tickets). Ticket and message text is member
// PII: it is returned to its member and never logged.

export interface SupportTicket {
  id: string;
  public_ref: string;
  channel: string;
  status: string;
  topic_key: string | null;
  help_article_id: string | null;
  unread: number;
  created_at: string;
  updated_at: string;
}

export interface SupportMessage {
  id: string;
  author_kind: 'member' | 'agent' | 'system';
  agent_display_name: string | null;
  body: string;
  quick_topic: string | null;
  created_at: string;
  read_by_member_at: string | null;
}

/** A keyset position: `at` is whole microseconds since the epoch, as text (platform keysets). */
export interface Position {
  at: string;
  id: string;
}

/** Each row's own position, for the next page's cursor; the routes leave it out of the answer. */
export type Positioned<T> = T & { position: string };

const micros = (column: SQL) => sql`((extract(epoch FROM ${column}) * 1000000)::bigint)::text`;
const fromMicros = (at: string) =>
  sql`(timestamptz 'epoch' + ${at}::bigint * interval '1 microsecond')`;

export interface SupportStore {
  open(
    memberId: string,
    input: {
      clientId: string;
      body: string;
      topicKey?: string;
      helpArticleId?: string;
      quickTopic?: string;
    },
  ): Promise<{ ticket: SupportTicket; message: SupportMessage; reused: boolean }>;
  /** At most `limit` + 1, newest first. */
  tickets(
    memberId: string,
    after: Position | undefined,
    limit: number,
  ): Promise<Positioned<SupportTicket>[]>;
  /** At most `limit` + 1, newest first; never a note. */
  messages(
    memberId: string,
    ticketId: string,
    after: Position | undefined,
    limit: number,
  ): Promise<Positioned<SupportMessage>[]>;
  reply(
    memberId: string,
    ticketId: string,
    input: { clientId: string; body: string; quickTopic?: string },
  ): Promise<SupportMessage>;
  markRead(memberId: string, ticketId: string): Promise<void>;
  feedback(
    memberId: string,
    input: {
      clientId: string;
      rating: number;
      text?: string;
      screenCode?: string;
      platform?: 'ios' | 'android' | 'web';
      appVersion?: string;
    },
  ): Promise<void>;
}

/** The SQLSTATE of a database error, through drizzle's wrapper. */
const codeOf = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

/** 0143's refusals as the contract's answers; anything else is rethrown. */
const refusal = (error: unknown): never => {
  switch (codeOf(error)) {
    case 'P0002':
      throw new ProblemError('not_found');
    case 'SPCLS':
      throw new ProblemError('ticket_closed');
    case 'SPCID':
      throw new ProblemError('idempotency_key_reused');
    case '23503':
      throw new ProblemError('validation', {
        errors: [{ path: 'help_article_id', code: 'not_allowed', message: 'No such help article' }],
      });
    default:
      throw error;
  }
};

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const TICKET_COLUMNS = sql`
  t.id::text AS id, t.public_ref, t.channel::text AS channel, t.status::text AS status, t.topic_key,
  t.help_article_id::text AS help_article_id,
  (SELECT count(*) FROM support_messages m
    WHERE m.ticket_id = t.id AND m.author_kind <> 'member' AND m.read_by_member_at IS NULL)::int
    AS unread,
  ${iso(sql`t.created_at`)} AS created_at, ${iso(sql`t.updated_at`)} AS updated_at`;

const ticketOf = async (tx: Tx, id: string) => {
  const [row] = (await tx.execute(
    sql`SELECT ${TICKET_COLUMNS} FROM support_tickets t WHERE t.id = ${id}::uuid`,
  )) as unknown as SupportTicket[];
  return row!;
};

/** One message by id, through the member's read (never a note). */
const messageOf = async (tx: Tx, ticketId: string, messageId: string) => {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, author_kind, agent_display_name, body, quick_topic,
           ${iso(sql`created_at`)} AS created_at, ${iso(sql`read_by_member_at`)} AS read_by_member_at
      FROM support_ticket_messages(${ticketId}::uuid, NULL, NULL, 101)
     WHERE id = ${messageId}::uuid`)) as unknown as SupportMessage[];
  return rows[0]!;
};

export const postgresSupportStore = (database: Database): SupportStore => {
  const asMember = <T>(memberId: string, fn: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, fn).catch(refusal);

  return {
    open: (memberId, input) =>
      asMember(memberId, async (tx) => {
        // P-1201 (TRX-108): a ticket names a member article only; a staff article is refused as a
        // missing one is (the foreign key's 23503 below), so its id tells the member nothing.
        if (input.helpArticleId) {
          const [staff] = (await tx.execute(sql`
            SELECT 1 AS found FROM help_articles
             WHERE id = ${input.helpArticleId}::uuid AND audience <> 'member'`)) as unknown as {
            found: number;
          }[];
          if (staff) refusal({ code: '23503' });
        }
        const [row] = (await tx.execute(sql`
          SELECT ticket_id::text AS ticket_id, message_id::text AS message_id
            FROM open_support_ticket(${input.clientId}::uuid, ${input.body}, ${input.topicKey ?? null},
                                     ${input.helpArticleId ?? null}::uuid, ${input.quickTopic ?? null})`)) as unknown as {
          ticket_id: string;
          message_id: string;
        }[];
        const ticket = await ticketOf(tx, row!.ticket_id);
        // Reused when an earlier member message is on the ticket (true for a repeat as well).
        const [first] = (await tx.execute(sql`
          SELECT id::text AS id FROM support_messages
           WHERE ticket_id = ${row!.ticket_id}::uuid ORDER BY created_at, id LIMIT 1`)) as unknown as {
          id: string;
        }[];
        const reused = first?.id !== row!.message_id;
        // GAP-MOD14-63 (P-1208, TRX-982; coordinator 28 Dec 2026): a chat opened from a help
        // article marks the member's own "No" on it as followed by a chat, in this transaction, so
        // A27's count does not rest on the app's flag alone. The request's article, whether the
        // ticket is created or the open one reused (a reused ticket keeps the article it was opened
        // with, or none). Only the member's vote (also row policy help_article_votes_own_change),
        // only a No. A created ticket's article was checked to exist (its foreign key); a reused
        // one's is not stored, and an article that does not exist has no vote to mark. A repeat
        // changes nothing (`AND NOT opened_chat`).
        if (input.helpArticleId) {
          await tx.execute(sql`
            UPDATE help_article_votes SET opened_chat = true
             WHERE article_id = ${input.helpArticleId}::uuid AND user_id = ${memberId}::uuid
               AND NOT helpful AND NOT opened_chat`);
        }
        return {
          ticket,
          message: await messageOf(tx, row!.ticket_id, row!.message_id),
          reused,
        };
      }),

    tickets: (memberId, after, limit) =>
      asMember(
        memberId,
        async (tx) =>
          (await tx.execute(sql`
            SELECT ${TICKET_COLUMNS}, ${micros(sql`t.created_at`)} AS position FROM support_tickets t
             WHERE t.user_id = ${memberId}::uuid
               ${after ? sql`AND (t.created_at, t.id) < (${fromMicros(after.at)}, ${after.id}::uuid)` : sql``}
             ORDER BY t.created_at DESC, t.id DESC
             LIMIT ${limit + 1}`)) as unknown as Positioned<SupportTicket>[],
      ),

    messages: (memberId, ticketId, after, limit) =>
      asMember(
        memberId,
        async (tx) =>
          (await tx.execute(sql`
            SELECT id::text AS id, author_kind, agent_display_name, body, quick_topic,
                   ${iso(sql`created_at`)} AS created_at,
                   ${iso(sql`read_by_member_at`)} AS read_by_member_at,
                   ${micros(sql`created_at`)} AS position
              FROM support_ticket_messages(${ticketId}::uuid,
                                           ${after ? fromMicros(after.at) : sql`NULL::timestamptz`},
                                           ${after?.id ?? null}::uuid, ${limit + 1})`)) as unknown as Positioned<SupportMessage>[],
      ),

    reply: (memberId, ticketId, input) =>
      asMember(memberId, async (tx) => {
        const [row] = (await tx.execute(sql`
          SELECT post_support_message(${input.clientId}::uuid, ${ticketId}::uuid, ${input.body},
                                      ${input.quickTopic ?? null})::text AS id`)) as unknown as {
          id: string;
        }[];
        return messageOf(tx, ticketId, row!.id);
      }),

    markRead: (memberId, ticketId) =>
      asMember(memberId, async (tx) => {
        await tx.execute(sql`SELECT mark_support_read(${ticketId}::uuid)`);
      }),

    feedback: (memberId, input) =>
      asMember(memberId, async (tx) => {
        await tx.execute(sql`
          SELECT send_feedback(${input.clientId}::uuid, ${input.rating}::smallint, ${input.text ?? null},
                               ${input.screenCode ?? null}, ${input.platform ?? null}::platform_t,
                               ${input.appVersion ?? null})`);
      }),
  };
};
