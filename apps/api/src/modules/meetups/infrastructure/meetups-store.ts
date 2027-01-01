import {
  answerCheckin,
  recordMeetupFeedback,
  raiseEscalation,
  snoozeCheckin,
  setCheckinCoarseLocation,
  cancelMeetup,
  cancelMeetupsForPair,
  createMeetup,
  proposeMeetupTime,
  respondMeetup,
  withMemberTx,
  type CoarsePoint,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { postgresGroupCardWrites, type GroupCardWrites } from '../../groups';
import type {
  CancelledMeetup,
  CheckinRow,
  CreatedMeetup,
  MeetupDetailRow,
  MeetupRow,
  MeetupsStore,
  ProposalRow,
  RsvpRow,
} from '../application/meetup-ports';

// Meet-ups on PostgreSQL (MOD-13-API-03, P-0555; TRX-340), each call in the member's own
// transaction. Writes are migration 0154's definers (packages/db `meetup-writes.ts`); reads run
// under 0142's row security with 0150's group rule, so what comes back is what the member may see
// (rule 19: never an RSVP of a member blocked with them). No location of a member is read here: a
// venue's point is a public place.
//
// A group event's pinned card (P-1288, TRX-1062; GAP-MOD13-16, GAP-MOD12-42) is MOD-12's, written
// in the same transaction through `GroupCardWrites`: create posts it as the creator, so the
// meet-up and its card commit or roll back together; a cancel unpins it as the cancelling member
// when they still reach the group (else the cancel stands and `meetup.reminders` unpins it).
// Before it, the service reads the group's post context through the same port (P-1306).

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface RawMeetup {
  id: string;
  kind: 'date' | 'group';
  title: string;
  cost_note: string | null;
  created_by: string;
  conversation_id: string | null;
  group_id: string | null;
  venue_id: string;
  venue_name: string;
  venue_area: string | null;
  venue_category: string;
  venue_busy: string | null;
  latitude: number;
  longitude: number;
  starts_at: string;
  ends_at: string;
  capacity: number | null;
  join_rule: string;
  status: string;
  share_with_trusted: boolean;
  invite_expires_at: string | null;
  cancelled_at: string | null;
  cancel_reason_code: string | null;
}

const toMeetup = (r: RawMeetup): MeetupRow => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  costNote: r.cost_note,
  createdBy: r.created_by,
  conversationId: r.conversation_id,
  groupId: r.group_id,
  venue: {
    id: r.venue_id,
    name: r.venue_name,
    area: r.venue_area,
    category: r.venue_category,
    busyHoursNote: r.venue_busy,
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
  },
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  capacity: r.capacity === null ? null : Number(r.capacity),
  joinRule: r.join_rule,
  status: r.status,
  shareWithTrusted: r.share_with_trusted,
  inviteExpiresAt: r.invite_expires_at,
  cancelledAt: r.cancelled_at,
  cancelReasonCode: r.cancel_reason_code,
});

const meetupSql = (meetupId: string) => sql`
  SELECT m.id::text AS id, m.kind::text AS kind, m.title, m.cost_note, m.created_by::text AS created_by,
         m.conversation_id::text AS conversation_id, m.group_id::text AS group_id,
         v.id::text AS venue_id, v.name AS venue_name, v.area AS venue_area,
         v.category AS venue_category, v.busy_hours_note AS venue_busy,
         ST_Y(v.location::geometry) AS latitude, ST_X(v.location::geometry) AS longitude,
         ${iso(sql`m.starts_at`)} AS starts_at, ${iso(sql`m.ends_at`)} AS ends_at, m.capacity,
         m.join_rule::text AS join_rule, m.status::text AS status, m.share_with_trusted,
         ${iso(sql`m.invite_expires_at`)} AS invite_expires_at,
         ${iso(sql`m.cancelled_at`)} AS cancelled_at, m.cancel_reason_code
    FROM meetups m JOIN venues v ON v.id = m.venue_id
   WHERE m.id = ${meetupId}::uuid`;

interface RawRsvp {
  user_id: string;
  status: string;
  added_to_calendar: boolean;
  responded_at: string | null;
}

const toRsvp = (r: RawRsvp): RsvpRow => ({
  userId: r.user_id,
  status: r.status,
  addedToCalendar: r.added_to_calendar,
  respondedAt: r.responded_at,
});

const rsvpColumns = sql`r.user_id::text AS user_id, r.status::text AS status, r.added_to_calendar,
  ${iso(sql`r.responded_at`)} AS responded_at`;

interface RawProposal {
  id: string;
  proposed_by: string;
  starts_at: string;
  status: string;
  created_at: string;
}

const toProposal = (p: RawProposal): ProposalRow => ({
  id: p.id,
  proposedBy: p.proposed_by,
  startsAt: p.starts_at,
  status: p.status,
  createdAt: p.created_at,
});

const proposalColumns = sql`p.id::text AS id, p.proposed_by::text AS proposed_by,
  ${iso(sql`p.starts_at`)} AS starts_at, p.status, ${iso(sql`p.created_at`)} AS created_at`;

/** The member's own check-in (0142: their own rows only), never its coarse location. */
const ownCheckin = async (
  tx: Tx,
  memberId: string,
  meetupId: string,
): Promise<CheckinRow | null> => {
  const [checkin] = await rows<{
    status: string;
    due_at: string;
    respond_by: string;
    snooze_count: number;
    responded_at: string | null;
    response: string | null;
  }>(
    tx,
    sql`SELECT c.status::text AS status, ${iso(sql`c.due_at`)} AS due_at,
               ${iso(sql`c.respond_by`)} AS respond_by, c.snooze_count,
               ${iso(sql`c.responded_at`)} AS responded_at, c.response
          FROM safety_checkins c
         WHERE c.meetup_id = ${meetupId}::uuid AND c.user_id = ${memberId}::uuid`,
  );
  return checkin
    ? {
        status: checkin.status,
        dueAt: checkin.due_at,
        respondBy: checkin.respond_by,
        snoozeCount: Number(checkin.snooze_count),
        respondedAt: checkin.responded_at,
        response: checkin.response,
      }
    : null;
};

export const postgresMeetupsStore = (
  database: Database,
  cards: GroupCardWrites = postgresGroupCardWrites,
): MeetupsStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);

  /**
   * P-1431 (0382, rule 11): the member's coarse location on their own check-in, in its own
   * savepoint, so a refusal (no check-in, or one answered ok) never undoes the answer or the press.
   */
  const keepLocation = async (
    tx: Tx,
    memberId: string,
    meetupId: string,
    point: CoarsePoint | null,
  ) => {
    await setCheckinCoarseLocation(tx, { actorId: memberId, meetupId, point });
  };

  const read = async (tx: Tx, meetupId: string) => {
    const [raw] = await rows<RawMeetup>(tx, meetupSql(meetupId));
    return raw ? toMeetup(raw) : null;
  };

  return {
    create: (memberId, input) =>
      as(memberId, async (tx) => {
        const written = await createMeetup(tx, { actorId: memberId, ...input });
        if (!written.ok) return written;
        const groupId = input.kind === 'group' ? input.groupId : null;
        const value: CreatedMeetup = {
          id: written.value,
          groupId,
          cardId: groupId ? await cards.post(tx, memberId, groupId, written.value) : null,
        };
        return { ok: true as const, value };
      }),
    groupPostContext: (memberId, groupId) =>
      as(memberId, (tx) => cards.postContext(tx, memberId, groupId)),
    read: (memberId, meetupId) => as(memberId, (tx) => read(tx, meetupId)),
    detail: (memberId, meetupId) =>
      as(memberId, async (tx): Promise<MeetupDetailRow | null> => {
        const meetup = await read(tx, meetupId);
        if (!meetup) return null;
        const rsvps = await rows<RawRsvp>(
          tx,
          sql`SELECT ${rsvpColumns} FROM meetup_rsvps r WHERE r.meetup_id = ${meetupId}::uuid
               ORDER BY r.responded_at NULLS LAST, r.user_id`,
        );
        const [counts] = await rows<{ going: number; maybe: number }>(
          tx,
          sql`SELECT count(*) FILTER (WHERE r.status = 'going')::int AS going,
                     count(*) FILTER (WHERE r.status = 'maybe')::int AS maybe
                FROM meetup_rsvps r WHERE r.meetup_id = ${meetupId}::uuid`,
        );
        const proposals = await rows<RawProposal>(
          tx,
          sql`SELECT ${proposalColumns} FROM meetup_time_proposals p
               WHERE p.meetup_id = ${meetupId}::uuid ORDER BY p.created_at DESC, p.id DESC`,
        );
        const myCheckin = await ownCheckin(tx, memberId, meetupId);
        return {
          ...meetup,
          rsvps: rsvps.map(toRsvp),
          goingCount: Number(counts?.going ?? 0),
          maybeCount: Number(counts?.maybe ?? 0),
          proposals: proposals.map(toProposal),
          myCheckin,
        };
      }),
    respond: (memberId, meetupId, status, addedToCalendar) =>
      as(memberId, (tx) =>
        respondMeetup(tx, { actorId: memberId, meetupId, status, addedToCalendar }),
      ),
    propose: (memberId, meetupId, startsAt) =>
      as(memberId, (tx) => proposeMeetupTime(tx, { actorId: memberId, meetupId, startsAt })),
    cancel: (memberId, meetupId, note) =>
      as(memberId, async (tx) => {
        const written = await cancelMeetup(tx, { actorId: memberId, meetupId, note });
        if (!written.ok) return written;
        const [row] = await rows<{ group_id: string | null }>(
          tx,
          sql`SELECT m.group_id::text AS group_id FROM meetups m
               WHERE m.id = ${meetupId}::uuid AND m.kind = 'group'`,
        );
        const groupId = row?.group_id ?? null;
        const value: CancelledMeetup = {
          groupId,
          cardUnpinned: groupId ? await cards.unpin(tx, memberId, groupId, meetupId) : false,
        };
        return { ok: true as const, value };
      }),
    cancelForPair: (memberId, otherId) =>
      as(memberId, async (tx) => {
        const written = await cancelMeetupsForPair(tx, { actorId: memberId, otherId });
        if (!written.ok) return written;
        // P-1365: the dates this transaction cancelled, which the actor may no longer read.
        const cancelled = await rows<{ meetup_id: string }>(
          tx,
          sql`SELECT meetup_id::text AS meetup_id
                FROM meetup_pair_cancelled_now(${memberId}::uuid, ${otherId}::uuid)`,
        );
        return {
          ok: true as const,
          value: { count: written.value, cancelled: cancelled.map((r) => r.meetup_id) },
        };
      }),
    rsvp: (memberId, meetupId) =>
      as(memberId, async (tx) => {
        const [raw] = await rows<RawRsvp>(
          tx,
          sql`SELECT ${rsvpColumns} FROM meetup_rsvps r
               WHERE r.meetup_id = ${meetupId}::uuid AND r.user_id = ${memberId}::uuid`,
        );
        return raw ? toRsvp(raw) : null;
      }),
    answerCheckin: (memberId, meetupId, response, location) =>
      as(memberId, async (tx) => {
        const answered = await answerCheckin(tx, { actorId: memberId, meetupId, response });
        if (!answered.ok) return answered;
        // P-1431: `ok` clears the location (no alert can follow); `need_help` keeps one sent.
        if (response === 'ok') await keepLocation(tx, memberId, meetupId, null);
        else if (location) await keepLocation(tx, memberId, meetupId, location);
        return answered;
      }),
    recordFeedback: (memberId, meetupId, feeling) =>
      as(memberId, (tx) => recordMeetupFeedback(tx, { actorId: memberId, meetupId, feeling })),
    snoozeCheckin: (memberId, meetupId, location) =>
      as(memberId, async (tx) => {
        const snoozed = await snoozeCheckin(tx, { actorId: memberId, meetupId });
        if (snoozed.ok && location) await keepLocation(tx, memberId, meetupId, location);
        return snoozed;
      }),
    checkin: (memberId, meetupId) => as(memberId, (tx) => ownCheckin(tx, memberId, meetupId)),
    raise: (input, location) =>
      as(input.userId, async (tx) => {
        const raised = await raiseEscalation(tx, input);
        if (raised.ok && location && input.meetupId) {
          await keepLocation(tx, input.userId, input.meetupId, location);
        }
        return raised;
      }),
    proposal: (memberId, proposalId) =>
      as(memberId, async (tx) => {
        const [raw] = await rows<RawProposal>(
          tx,
          sql`SELECT ${proposalColumns} FROM meetup_time_proposals p WHERE p.id = ${proposalId}::uuid`,
        );
        return raw ? toProposal(raw) : null;
      }),
  };
};
