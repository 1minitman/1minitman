import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// The A15 queue row of one escalation (MOD-13-API-09, P-0587; coordinator, 15 Dec 2026), read
// the same way by the API's desk and by the worker's `checkin.escalate` for `escalation.created`.
// It names no contact and holds no number or place: the member's nickname and city, the venue
// (a public place) and the times. Run it on a BYPASSRLS login (admin API, worker).

const CLOSED = sql`('resolved', 'false_alarm')`;
const URGENT = sql`('need_help', 'emergency_call')`;

/** `AdminEscalation` of the admin contract, as the API answers it and the events carry it. */
export interface EscalationQueueRow {
  id: string;
  public_ref: string;
  user_id: string;
  kind: string;
  status: string;
  meetup_id: string | null;
  checkin_id: string | null;
  report_id: string | null;
  assigned_admin_id: string | null;
  contacts_notified_at: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  outcome: string | null;
  created_at: string;
  member: { nickname: string | null; city: string | null };
  meetup: {
    venue_name: string | null;
    area: string | null;
    starts_at: string;
    ends_at: string;
  } | null;
  checkin: { due_at: string; respond_by: string; snooze_count: number } | null;
  contacts: { active: number; notified_at: string | null };
}

export interface EscalationRowRaw extends Record<string, unknown> {
  /** `created_at` to the microsecond (the queue's keyset: a millisecond would repeat rows). */
  created_key: string;
  id: string;
  public_ref: string;
  user_id: string;
  kind: string;
  status: string;
  meetup_id: string | null;
  checkin_id: string | null;
  report_id: string | null;
  assigned_admin_id: string | null;
  contacts_notified_at: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  outcome: string | null;
  created_at: string;
  nickname: string | null;
  city: string | null;
  venue_name: string | null;
  venue_area: string | null;
  starts_at: string | null;
  ends_at: string | null;
  due_at: string | null;
  respond_by: string | null;
  snooze_count: number | null;
  contacts_active: number;
  country: string | null;
  city_id: number | null;
  closed: number;
  urgent: number;
}

/** Raw rows carry timestamps as text; the contract wants ISO 8601. */
export const isoTime = (value: string | Date): string => new Date(value).toISOString();
export const isoTimeOrNull = (value: string | Date | null): string | null =>
  value === null ? null : isoTime(value);

export const ESCALATION_ROW_SELECT = sql`
  SELECT e.id::text AS id, e.public_ref,
         to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key, e.user_id::text AS user_id, e.kind::text AS kind,
         e.status, e.meetup_id::text AS meetup_id, e.checkin_id::text AS checkin_id,
         e.report_id::text AS report_id, e.assigned_admin_id::text AS assigned_admin_id,
         e.contacts_notified_at, e.acknowledged_at, e.resolved_at, e.outcome, e.created_at,
         p.nickname, coalesce(ci.name, p.city_name) AS city,
         v.name AS venue_name, v.area AS venue_area, m.starts_at, m.ends_at,
         c.due_at, c.respond_by, c.snooze_count,
         (SELECT count(*)::int FROM trusted_contacts t
           WHERE t.user_id = e.user_id AND t.status = 'active' AND t.removed_at IS NULL)
           AS contacts_active,
         u.country::text AS country, p.city_id,
         (CASE WHEN e.status IN ${CLOSED} THEN 1 ELSE 0 END)::int AS closed,
         (CASE WHEN e.kind::text IN ${URGENT} THEN 0 ELSE 1 END)::int AS urgent
    FROM safety_escalations e
    JOIN users u ON u.id = e.user_id
    LEFT JOIN profiles p ON p.user_id = e.user_id
    LEFT JOIN cities ci ON ci.id = p.city_id
    LEFT JOIN meetups m ON m.id = e.meetup_id
    LEFT JOIN venues v ON v.id = m.venue_id
    LEFT JOIN safety_checkins c ON c.id = e.checkin_id`;

export const toEscalationRow = (row: EscalationRowRaw): EscalationQueueRow => ({
  id: row.id,
  public_ref: row.public_ref,
  user_id: row.user_id,
  kind: row.kind,
  status: row.status,
  meetup_id: row.meetup_id,
  checkin_id: row.checkin_id,
  report_id: row.report_id,
  assigned_admin_id: row.assigned_admin_id,
  contacts_notified_at: isoTimeOrNull(row.contacts_notified_at),
  acknowledged_at: isoTimeOrNull(row.acknowledged_at),
  resolved_at: isoTimeOrNull(row.resolved_at),
  outcome: row.outcome,
  created_at: isoTime(row.created_at),
  member: { nickname: row.nickname, city: row.city },
  meetup:
    row.meetup_id !== null && row.starts_at !== null && row.ends_at !== null
      ? {
          venue_name: row.venue_name,
          area: row.venue_area,
          starts_at: isoTime(row.starts_at),
          ends_at: isoTime(row.ends_at),
        }
      : null,
  checkin:
    row.due_at !== null && row.respond_by !== null
      ? {
          due_at: isoTime(row.due_at),
          respond_by: isoTime(row.respond_by),
          snooze_count: Number(row.snooze_count ?? 0),
        }
      : null,
  contacts: {
    active: Number(row.contacts_active),
    notified_at: isoTimeOrNull(row.contacts_notified_at),
  },
});

/** One escalation's row and the member's country and city id (the event's scope), or null. */
export const readEscalationRow = async (
  tx: Tx,
  id: string,
): Promise<{ row: EscalationQueueRow; country: string | null; cityId: string | null } | null> => {
  const rows = (await tx.execute(
    sql`${ESCALATION_ROW_SELECT} WHERE e.id = ${id}::uuid`,
  )) as unknown as EscalationRowRaw[];
  const raw = rows[0];
  return raw
    ? {
        row: toEscalationRow(raw),
        country: raw.country,
        cityId: raw.city_id === null ? null : String(raw.city_id),
      }
    : null;
};
