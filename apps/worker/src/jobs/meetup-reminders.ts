import { enqueueNotification, withWorkerTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { meetupUpdatedFrames } from '../realtime/meetup-frames';
import {
  memberEventsFromProcess,
  type MemberEvents,
  type MemberFrame,
} from '../realtime/member-events';

/**
 * N08 "Group event reminder (24 h)" (MOD-13 plan §4.2; its catalogue row, `1 per event`, with the
 * once-per-event dedupe rule of migration 0033). The 24 hours are sourced, so fixed (coordinator,
 * 16 Dec 2026).
 */
export const GROUP_REMINDER_TEMPLATE = 'N08';
export const GROUP_REMINDER_HOURS = 24;

/**
 * GAP-MOD13-06 (open for these two; TRX-059: only MOD-11 assigns and seeds template codes, after the
 * wording is approved; coordinator, 16 Dec 2026): the "date invite expired" notice and the EV6 "How
 * was it?" prompt have no template. Until they do, the job makes the state change and counts the
 * notices due; each enqueue is added here with its literal code once MOD-11 seeds it (as
 * badge.reminders does for GAP-MOD06-24).
 */

/** Meet-ups considered per step and run (the job runs every 15 minutes). */
export const MEETUP_REMINDER_BATCH = 200;

export interface MeetupRemindersOutcome {
  /** Group events whose N08 went out this run. */
  eventsReminded: number;
  /** N08 rows queued (one per member). */
  membersNotified: number;
  /** Dates expired this run; each owes a "date invite expired" notice (GAP-MOD13-06). */
  datesExpired: number;
  /** Meet-ups completed this run; each owes the EV6 prompt (GAP-MOD13-06). */
  completed: number;
  /** Group event cards unpinned this run: their meet-up is cancelled or over (GAP-MOD12-42). */
  cardsUnpinned: number;
}

/** `enqueueNotification`'s shape, so a test can make the enqueue fail. */
export type Enqueue = (
  tx: Tx,
  input: Parameters<typeof enqueueNotification>[1],
) => Promise<unknown>;

/**
 * The event's day and time in the member's locale and zone (N08's `when`, "Saturday 11:00").
 * Nigerian Pidgin has no calendar data of its own, so it reads as English.
 */
export const eventTime = (startsAt: Date, locale: string, timeZone: string): string =>
  new Intl.DateTimeFormat(locale === 'fr' ? 'fr' : 'en-GB', {
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).format(startsAt);

interface Recipient extends Record<string, unknown> {
  user_id: string;
  locale: string;
  tz: string;
  /**
   * P-1033 (TRX-809; MOD-12 rule 19): who is going as this recipient's app counts it (the RSVP
   * read policy of 0142): their own RSVP and those of members with no block either way with them.
   */
  going: number;
}

/**
 * One group event's reminder, in one worker transaction: `reminder_sent_at` is claimed only while
 * it is empty and the event is still live and within 24 hours, and N08 is queued for every
 * recipient in the same transaction, so an enqueue that fails rolls the claim back and the next run
 * tries again (coordinator). Recipients: members with a `going` RSVP (the host too, when theirs is
 * `going`), still active in the group, with no block either way between them and the host. Each
 * row's dedupe key is (meet-up, member, kind): a rerun queues nothing twice. Null when another run
 * claimed it first or it no longer qualifies; else the members queued.
 */
export const remindGroupEvent = async (
  database: Database,
  id: string,
  enqueue: Enqueue = enqueueNotification,
): Promise<number | null> =>
  withWorkerTx(database, async (tx) => {
    const [event] = await tx.execute<{
      title: string;
      starts_at: string;
      host: string;
      group_name: string;
      place: string;
    }>(sql`
      UPDATE meetups m SET reminder_sent_at = now()
        FROM groups g, venues v
       WHERE m.id = ${id}::uuid AND g.id = m.group_id AND v.id = m.venue_id
         AND m.kind = 'group' AND m.reminder_sent_at IS NULL
         AND m.status IN ('scheduled', 'accepted') AND m.cancelled_at IS NULL
         AND m.starts_at > now()
         AND m.starts_at <= now() + make_interval(hours => ${GROUP_REMINDER_HOURS})
      RETURNING m.title, m.starts_at::text AS starts_at, m.created_by::text AS host,
                g.name AS group_name, v.name AS place`);
    if (!event) return null;
    const recipients = await tx.execute<Recipient>(sql`
      SELECT r.user_id::text AS user_id, u.locale::text AS locale,
             coalesce((SELECT name FROM pg_timezone_names WHERE name = p.timezone),
                      (SELECT name FROM pg_timezone_names WHERE name = c.timezone_default),
                      'UTC') AS tz,
             (SELECT count(*)::int FROM meetup_rsvps o
               WHERE o.meetup_id = r.meetup_id AND o.status = 'going'
                 AND (o.user_id = r.user_id OR NOT EXISTS (
                   SELECT 1 FROM blocks ob
                    WHERE ob.unblocked_at IS NULL
                      AND ((ob.blocker_id = o.user_id AND ob.blocked_id = r.user_id)
                        OR (ob.blocker_id = r.user_id AND ob.blocked_id = o.user_id))))) AS going
        FROM meetup_rsvps r
        JOIN meetups m ON m.id = r.meetup_id
        JOIN users u ON u.id = r.user_id AND u.deleted_at IS NULL
        JOIN group_members gm
          ON gm.group_id = m.group_id AND gm.user_id = r.user_id AND gm.status = 'active'
        LEFT JOIN profiles p ON p.user_id = u.id
        LEFT JOIN countries c ON c.iso2 = u.country
       WHERE r.meetup_id = ${id}::uuid AND r.status = 'going'
         AND NOT EXISTS (
           SELECT 1 FROM blocks b
            WHERE b.unblocked_at IS NULL
              AND ((b.blocker_id = r.user_id AND b.blocked_id = m.created_by)
                OR (b.blocker_id = m.created_by AND b.blocked_id = r.user_id)))
       ORDER BY r.user_id`);
    const startsAt = new Date(event.starts_at);
    for (const member of recipients) {
      await enqueue(tx, {
        templateCode: GROUP_REMINDER_TEMPLATE,
        recipient: { kind: 'member', userId: member.user_id },
        params: {
          group: event.group_name,
          event: event.title,
          when: eventTime(startsAt, member.locale, member.tz),
          place: event.place,
          count: String(member.going),
        },
        dedupeKey: `meetup_reminder:${id}:${member.user_id}:n08`,
      });
    }
    return recipients.length;
  });

/**
 * `meetup.reminders` (MOD-13-WRK-01, P-0623; plan §4.2; TRX-058, TRX-406), every 15 minutes:
 * - group events starting within 24 hours, not yet reminded: N08 to their recipients
 *   (`remindGroupEvent`);
 * - dates still `proposed` or `new_time_suggested` past `invite_expires_at`: `expired`;
 * - meet-ups `scheduled` or `accepted` past `ends_at`: `completed` (TRX-058);
 * - P-1288 (GAP-MOD12-42): a group event's pinned card whose meet-up is cancelled, completed or
 *   past its end is unpinned (`unpinEndedCards`).
 * A cancelled, expired or completed meet-up is never touched again. The two notices the state
 * changes owe are counted while GAP-MOD13-06 is open.
 */
export const sendMeetupReminders = async (
  database: Database,
  {
    signal,
    onlyMeetups,
    enqueue,
    events,
    logger,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these meet-ups and no others. */
    onlyMeetups?: readonly string[];
    /** Tests only: the enqueue to use. */
    enqueue?: Enqueue;
    /**
     * P-1367: `meetup.updated` for each date expired and meet-up completed, after the commit.
     * Absent, no frame goes.
     */
    events?: MemberEvents | null;
    logger?: Pick<Logger, 'warn'>;
  } = {},
): Promise<MeetupRemindersOutcome> => {
  const scope = onlyMeetups ? [...onlyMeetups] : null;
  const scoped = scope ? database.sql`AND id = ANY(${scope}::uuid[])` : database.sql``;
  const outcome: MeetupRemindersOutcome = {
    eventsReminded: 0,
    membersNotified: 0,
    datesExpired: 0,
    completed: 0,
    cardsUnpinned: 0,
  };

  const due = await database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM meetups
     WHERE kind = 'group' AND reminder_sent_at IS NULL
       AND status IN ('scheduled', 'accepted') AND cancelled_at IS NULL
       AND starts_at > now() AND starts_at <= now() + make_interval(hours => ${GROUP_REMINDER_HOURS}::int)
       ${scoped}
     ORDER BY starts_at, id LIMIT ${MEETUP_REMINDER_BATCH}`;
  for (const { id } of due) {
    if (signal?.aborted) return outcome;
    const sent = await remindGroupEvent(database, id, enqueue);
    if (sent !== null) {
      outcome.eventsReminded += 1;
      outcome.membersNotified += sent;
    }
  }
  if (signal?.aborted) return outcome;

  // P-1367: each state change's frames are built in its transaction and sent after the commit.
  const publish = async (frames: MemberFrame[]) => {
    if (!events || frames.length === 0) return;
    const failed = await events.publish(frames);
    if (failed > 0) logger?.warn('meetup.updated frames not published', { failed });
  };
  const expired = await withWorkerTx(database, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      UPDATE meetups SET status = 'expired'
       WHERE id IN (
         SELECT id FROM meetups
          WHERE kind = 'date' AND status IN ('proposed', 'new_time_suggested')
            AND invite_expires_at < now()
            ${scope ? sql`AND id = ANY(${`{${scope.join(',')}}`}::uuid[])` : sql``}
          ORDER BY invite_expires_at, id LIMIT ${MEETUP_REMINDER_BATCH}
          FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id`);
    const frames: MemberFrame[] = [];
    if (events) {
      for (const row of rows) frames.push(...(await meetupUpdatedFrames(tx, row.id, 'expired')));
    }
    return { count: rows.length, frames };
  });
  outcome.datesExpired = expired.count;
  await publish(expired.frames);
  if (signal?.aborted) return outcome;

  const completed = await withWorkerTx(database, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      UPDATE meetups SET status = 'completed'
       WHERE id IN (
         SELECT id FROM meetups
          WHERE status IN ('scheduled', 'accepted') AND ends_at < now()
            ${scope ? sql`AND id = ANY(${`{${scope.join(',')}}`}::uuid[])` : sql``}
          ORDER BY ends_at, id LIMIT ${MEETUP_REMINDER_BATCH}
          FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id`);
    const frames: MemberFrame[] = [];
    if (events) {
      for (const row of rows) {
        frames.push(...(await meetupUpdatedFrames(tx, row.id, 'completed')));
      }
    }
    return { count: rows.length, frames };
  });
  outcome.completed = completed.count;
  await publish(completed.frames);
  if (signal?.aborted) return outcome;

  outcome.cardsUnpinned = await unpinEndedCards(database, scope);
  return outcome;
};

/**
 * GAP-MOD12-42 (P-1288, TRX-1062): a group meet-up's card leaves the pinned strip once the meet-up
 * is over: `completed`, `expired`, or past `ends_at` before the step above has marked it. A
 * cancelled one's card was unpinned by its cancel (the API, in the cancel's transaction); this also
 * unpins one the cancelling member could no longer reach, or one pinned again afterwards. The
 * worker's own login, which bypasses row security, writes `is_pinned` directly: no definer is
 * needed, and no card is posted here (GAP-MOD12-43). No frame is sent: the card still shows the
 * meet-up's state, and clients re-read the strip. A batch per run; the next run takes the rest.
 */
export const unpinEndedCards = async (
  database: Database,
  scope: readonly string[] | null = null,
): Promise<number> => {
  const unpinned = await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      UPDATE group_messages x SET is_pinned = false
       WHERE (x.group_id, x.id, x.created_at) IN (
         SELECT gm.group_id, gm.id, gm.created_at FROM group_messages gm
           JOIN meetups m ON m.id = gm.meetup_id AND m.group_id = gm.group_id
          WHERE gm.is_pinned AND gm.kind = 'system'
            AND (m.status IN ('cancelled', 'completed', 'expired') OR m.ends_at < now())
            ${scope ? sql`AND m.id = ANY(${`{${scope.join(',')}}`}::uuid[])` : sql``}
          ORDER BY gm.group_id, gm.id LIMIT ${MEETUP_REMINDER_BATCH}
          FOR UPDATE OF gm SKIP LOCKED)
      RETURNING x.id`),
  );
  return unpinned.length;
};

/** `meetup.reminders`; `events` opens the member channel for a run (P-1367). */
export const createMeetupReminders = (deps: { events: () => MemberEvents | null }) =>
  defineJob({
    name: 'meetup.reminders',
    async handle(_payload, { database, logger, signal }) {
      const events = deps.events();
      let outcome: MeetupRemindersOutcome;
      try {
        outcome = await sendMeetupReminders(database, {
          ...(signal ? { signal } : {}),
          events,
          logger,
        });
      } finally {
        events?.close();
      }
      logger.info('meetup.reminders finished', {
        ...outcome,
        // GAP-MOD13-06: owed, not sent, until MOD-11 seeds their templates.
        expiredNoticesAwaitingTemplate: outcome.datesExpired,
        feedbackPromptsAwaitingTemplate: outcome.completed,
      });
    },
  });

export const meetupReminders = createMeetupReminders({ events: memberEventsFromProcess });
