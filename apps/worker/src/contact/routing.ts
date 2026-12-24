import { CASE_PRIORITY } from '@1minitman/db/schema';
import type { ContactPrivacyTopic } from '@1minitman/contracts';
import type postgres from 'postgres';

// Where a stored website submission goes (MOD-14-API-followup-submission-routing, P-0640; TRX-424;
// MOD-14 plan rules 16 and 17; TRX-064; coordinator rulings, 16 Dec 2026). The public API only
// commits the `contact_submissions` row: the member and public login writes no ticket, message or
// case (row-level security on the support tables, 0139). `contact.route_submissions` opens them
// here, as `app_worker`:
//   - `support` → a `support_tickets` row, `channel = 'web_form'`, the submission's address as
//     `contact_email`, its message as the first message (rule 17);
//   - `safety` with an address → a `channel = 'safety'` ticket and, when urgent (rule 16:
//     `under_18`, `threats_violence`; the trigger sets `priority`), a `safety_escalation` case;
//   - `safety` without an address → the case alone, urgent or not: `support_tickets` needs a member
//     or an address (CHECK `user_id IS NOT NULL OR contact_email IS NOT NULL`, GAP-MOD14-32), and
//     every safety report must reach trust and safety (coordinator, 16 Dec 2026);
//   - a held safety report (`routed_to = 'held_rate_limit'`) → the case alone, urgent or not, never
//     a ticket (GAP-MOD14-36, GAP-MOD14-51): A29's held list is not one trust and safety can read;
//   - a case is at `CASE_PRIORITY.highest` only for an urgent report (rule 16); else the column's
//     default (GAP-MOD14-50);
//   - `data_request` whose topic names a request kind → a `privacy_requests` row (P-0764; TRX-539;
//     GAP-MOD14-34; MOD-14 rule 17, MOD-16 rule 29): `source = 'web_form'`, the submission's
//     address as `contact_email` (masked on every read), `contact_submission_id`, `due_at` from
//     `privacy.sla_days.<kind>`, no member (an unverified address is never matched to an account,
//     rule 22). `withdraw_consent` is `object` (TRX-086). `other`, an unknown topic and
//     `erase_sensitive` stay `new` for the DPO: `sensitive.erase` would close an erase_sensitive
//     request naming no member with nothing erased, and A36 cannot complete or reject one;
//   - every other kind stays `new` for A29.

type Tx = postgres.TransactionSql;

/** `support_messages.body` is 1–4,000 characters; a submission's message is up to 5,000. */
export const MESSAGE_BODY_MAX = 4000;

/** `routed_to` of a safety report held over `public.forms` (MOD-14-API-07). */
export const HELD_RATE_LIMIT = 'held_rate_limit';
/** `routed_to` the API's placeholders left outside production before P-0640: still unrouted. */
export const PLACEHOLDER = 'placeholder';

/** Ticket priority 5 is urgent (plan rule 12, §5 "5 = urgent"); others take the column default. */
export const TICKET_PRIORITY_URGENT = 5;

/** The author of a routed message: a website visitor, neither member nor staff (0198). */
export const VISITOR_AUTHOR = 'visitor';

/** The P-0552 case source for a website safety report (TRX-064). */
export const CASE_SOURCE_TABLE = 'contact_submissions';

export interface SubmissionRow {
  id: string;
  kind: string;
  email: string | null;
  topic: string | null;
  message: string;
  priority: 'normal' | 'urgent';
  routedTo: string | null;
  ticketId: string | null;
}

export interface RoutingPlan {
  ticket: 'web_form' | 'safety' | null;
  safetyCase: boolean;
  /** The privacy request kind a `data_request` opens (P-0764); absent for the other kinds. */
  privacyRequest?: RoutedPrivacyKind;
}

/** `routed_to` of a `data_request` that opened its privacy request (P-0764). */
export const ROUTED_PRIVACY_REQUEST = 'privacy_request';

/** The privacy request kind each routable W33 topic opens (TRX-086: withdrawing consent objects). */
export const PRIVACY_TOPIC_KINDS = {
  access: 'access',
  export: 'export',
  rectify: 'rectify',
  erase_account: 'erase_account',
  object: 'object',
  restrict_processing: 'restrict_processing',
  withdraw_consent: 'object',
} as const satisfies Partial<Record<ContactPrivacyTopic, string>>;
export type RoutedPrivacyKind = (typeof PRIVACY_TOPIC_KINDS)[keyof typeof PRIVACY_TOPIC_KINDS];
/** The topics that route; any other `data_request` stays `new`. */
export const ROUTABLE_PRIVACY_TOPICS = Object.keys(PRIVACY_TOPIC_KINDS);

const privacyKindOf = (topic: string | null): RoutedPrivacyKind | null =>
  topic !== null && Object.hasOwn(PRIVACY_TOPIC_KINDS, topic)
    ? PRIVACY_TOPIC_KINDS[topic as keyof typeof PRIVACY_TOPIC_KINDS]
    : null;

/** What one submission needs (rule 17 and the rulings above); null: nothing, it stays `new`. */
export const planRouting = (row: SubmissionRow): RoutingPlan | null => {
  if (row.kind === 'support') return { ticket: 'web_form', safetyCase: false };
  if (row.kind === 'data_request') {
    const kind = privacyKindOf(row.topic);
    return kind ? { ticket: null, safetyCase: false, privacyRequest: kind } : null;
  }
  if (row.kind !== 'safety') return null;
  if (row.routedTo === HELD_RATE_LIMIT || row.email === null) {
    return { ticket: null, safetyCase: true };
  }
  return { ticket: 'safety', safetyCase: row.priority === 'urgent' };
};

/** The marker that leads part `n` of `m`: `(n/m) `. */
export const partMarker = (n: number, m: number) => `(${n}/${m}) `;

/**
 * The message as ticket messages of at most `max` characters (`char_length`, code points), in
 * order (GAP-MOD14-49). A message that fits is one message, unmarked; a longer one is split and
 * each part led by `(n/m) `, the marker counted in the part's length. Nothing is cut off: the
 * parts less their markers are the message.
 */
export const splitMessage = (text: string, max = MESSAGE_BODY_MAX): string[] => {
  const points = Array.from(text);
  if (points.length <= max) return [text];
  // The widest marker is `(m/m) `; settle m and the room each part leaves for text.
  let count = 2;
  for (;;) {
    const room = max - partMarker(count, count).length;
    const needed = Math.ceil(points.length / room);
    if (needed <= count) break;
    count = needed;
  }
  const room = max - partMarker(count, count).length;
  const parts: string[] = [];
  for (let start = 0, n = 1; start < points.length; start += room, n += 1) {
    parts.push(partMarker(n, count) + points.slice(start, start + room).join(''));
  }
  return parts;
};

/** Opens the submission's ticket with its message; answers the ticket id. */
export type TicketOpener = (
  tx: Tx,
  row: SubmissionRow,
  channel: 'web_form' | 'safety',
) => Promise<string>;

/** Opens (or finds) the submission's `safety_escalation` case; answers the case id. */
export type CaseOpener = (tx: Tx, row: SubmissionRow) => Promise<string>;

/** Opens (or finds) the submission's privacy request; answers its id. */
export type PrivacyRequestOpener = (
  tx: Tx,
  row: SubmissionRow,
  kind: RoutedPrivacyKind,
) => Promise<string>;

export interface Openers {
  ticket: TicketOpener;
  safetyCase: CaseOpener;
  privacyRequest: PrivacyRequestOpener;
}

/**
 * The ticket: the contact's address (no member: a website visitor is not signed in), the topic as
 * its subject, `pending_agent` as a member's new ticket is (0143, rule 8), due
 * `support.first_response_hours` from now (rule 4; none while the key is unset, as 0143), urgent
 * for an urgent report, else the column default. The message is the visitor's
 * (`author_kind = 'visitor'`, no author id), in as many messages as `support_messages.body`
 * needs, a microsecond apart so they read in order.
 */
export const openTicket: TicketOpener = async (tx, row, channel) => {
  const priority =
    row.priority === 'urgent' ? tx`${TICKET_PRIORITY_URGENT}::smallint` : tx`DEFAULT`;
  const [ticket] = await tx<{ id: string }[]>`
    INSERT INTO support_tickets (contact_email, channel, subject, status, priority, reply_due_at)
    VALUES (${row.email}::citext, ${channel}::ticket_channel_t, ${row.topic}, 'pending_agent',
            ${priority},
            (SELECT now() + make_interval(hours => (rc.value #>> '{}')::int)
               FROM remote_config rc WHERE rc.key = 'support.first_response_hours'))
    RETURNING id::text AS id`;
  const parts = splitMessage(row.message);
  for (const [index, body] of parts.entries()) {
    await tx`
      INSERT INTO support_messages (ticket_id, author_kind, body, created_at)
      VALUES (${ticket!.id}::uuid, ${VISITOR_AUTHOR}::author_kind_t, ${body},
              now() + make_interval(secs => ${index}::float8 / 1000000))`;
  }
  return ticket!.id;
};

/**
 * The submission's privacy request (P-0764): due `privacy.sla_days.<kind>` days from now, as the
 * DPO's own create sets it; a missing key throws, so the row stays `new` and the run reports it.
 * One per submission (`uq_privacy_request_submission`, 0223): a second call finds the first. The
 * message stays on the submission, which A36 links to; nothing of it is copied.
 */
export const openPrivacyRequest: PrivacyRequestOpener = async (tx, row, kind) => {
  const [made] = await tx<{ id: string }[]>`
    INSERT INTO privacy_requests (kind, source, contact_email, contact_submission_id, due_at)
    SELECT ${kind}::privacy_request_t, 'web_form', ${row.email}, ${row.id}::uuid,
           now() + make_interval(days => (rc.value #>> '{}')::int)
      FROM remote_config rc WHERE rc.key = ${`privacy.sla_days.${kind}`}
    ON CONFLICT (contact_submission_id) WHERE contact_submission_id IS NOT NULL DO NOTHING
    RETURNING id::text AS id`;
  if (made) return made.id;
  const [found] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM privacy_requests WHERE contact_submission_id = ${row.id}::uuid`;
  if (!found) throw new Error(`privacy.sla_days.${kind} is not set`);
  return found.id;
};

/**
 * MOD-09's case for a website safety report, in P-0552's shape (`supportTicketCases`): kind
 * `safety_escalation`, source `contact_submissions` and the submission's id (TRX-064), no subject
 * or country (a visitor), queued, due at the submission's own `sla_due_at` (rule 16: the trigger
 * sets it from `contact.safety_sla_minutes.urgent` or `.normal`). `CASE_PRIORITY.highest` for an
 * urgent report (rule 16); any other takes the column default, `moderation_cases.priority`
 * DEFAULT 3 (0001), as `CASE_PRIORITY` names no middle value (GAP-MOD14-50). One case per
 * submission (UNIQUE kind, source_table, source_id): a second call finds the first.
 */
export const openSafetyCase: CaseOpener = async (tx, row) => {
  const priority = row.priority === 'urgent' ? tx`${CASE_PRIORITY.highest}::smallint` : tx`DEFAULT`;
  const [created] = await tx<{ id: string }[]>`
    INSERT INTO moderation_cases (kind, source_table, source_id, priority, status, sla_due_at)
    VALUES ('safety_escalation', ${CASE_SOURCE_TABLE}, ${row.id}::uuid, ${priority}, 'queued',
            (SELECT c.sla_due_at FROM contact_submissions c WHERE c.id = ${row.id}::uuid))
    ON CONFLICT (kind, source_table, source_id) DO NOTHING
    RETURNING id::text AS id`;
  if (created) return created.id;
  const [found] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM moderation_cases
     WHERE kind = 'safety_escalation' AND source_table = ${CASE_SOURCE_TABLE}
       AND source_id = ${row.id}::uuid`;
  return found!.id;
};

export const sqlOpeners: Openers = {
  ticket: openTicket,
  safetyCase: openSafetyCase,
  privacyRequest: openPrivacyRequest,
};
