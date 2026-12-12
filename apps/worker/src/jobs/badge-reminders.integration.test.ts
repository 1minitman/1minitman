import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  badgeReminders,
  NEEDS_FIX_REMINDER_KEY,
  NEEDS_FIX_TEMPLATE,
  parseReminderHours,
  remindNeedsFix,
  REVIEW_REMINDER_KEY,
  sendBadgeReminders,
} from './badge-reminders';

// badge.reminders as app_worker (MOD-06-WRK-02, P-0419; plan §4.2; TRX-231), with the seeded
// delays (12 h review, 24 h needs-fix; migration 0007). Every run is limited to this file's own
// members (`onlyUsers`); their applications, purchases and members are removed after (their
// notification rows go with the members).
describe.skipIf(!databaseTestsReady)('badge.reminders', () => {
  let worker: Database;
  const members: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    if (members.length > 0) {
      await worker.sql`DELETE FROM badge_applications WHERE user_id = ANY(${members}::uuid[])`;
      await worker.sql`DELETE FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      );
    }
    await worker.close();
  });

  /** A member with a paid application `hoursAgo` into its state. */
  const application = async ({
    status,
    hoursAgo,
    reminded = false,
  }: {
    status: 'needs_fix' | 'submitted' | 'in_review';
    hoursAgo: number;
    reminded?: boolean;
  }) => {
    const userId = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${userId}, ${`brm-${userId}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(userId);
    const fix = status === 'needs_fix';
    const [row] = await worker.sql<{ id: string }[]>`
      WITH paid AS (
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment)
        SELECT ${userId}, p.product_id, p.id, p.provider, ${`tx-${userId}`}, ${`idem-${userId}`},
               'purchase', 'succeeded', p.amount_usd_cents, 'store', 'sandbox'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = 'black_badge' AND p.provider = 'google_play'
         ORDER BY p.version DESC LIMIT 1
        RETURNING id)
      INSERT INTO badge_applications (user_id, status, submitted_at, payment_transaction_id,
                                      decided_at, fix_step, decision_reason_code,
                                      member_message_key, reminder_sent_at)
      SELECT ${userId}, ${status}::badge_status_t,
             now() - make_interval(hours => ${hoursAgo}::int + ${fix ? 24 : 0}::int), paid.id,
             ${fix ? worker.sql`now() - make_interval(hours => ${hoursAgo}::int)` : null},
             ${fix ? 'photo' : null}::badge_step_t, ${fix ? 'face_not_clear' : null},
             ${fix ? 'badge.fix.face_not_clear' : null}, ${reminded ? worker.sql`now()` : null}
        FROM paid
      RETURNING id::text AS id`;
    return { userId, id: row!.id };
  };
  const stateOf = async (id: string) => {
    const [row] = await worker.sql<{ reminded: boolean }[]>`
      SELECT reminder_sent_at IS NOT NULL AS reminded FROM badge_applications WHERE id = ${id}`;
    return row!.reminded;
  };
  const notices = async (userId: string) =>
    worker.sql<{ template_code: string; channel: string; params: unknown; dedupe_key: string }[]>`
      SELECT template_code, channel::text AS channel, params, dedupe_key FROM notifications
       WHERE user_id = ${userId} ORDER BY channel`;

  test('needs-fix: N13 again with the step, after the seeded 24 hours, once', async () => {
    const due = await application({ status: 'needs_fix', hoursAgo: 25 });
    const early = await application({ status: 'needs_fix', hoursAgo: 23 });
    const done = await application({ status: 'needs_fix', hoursAgo: 30, reminded: true });
    const outcome = await sendBadgeReminders(worker, {
      onlyUsers: [due.userId, early.userId, done.userId],
    });
    expect(outcome).toEqual({ needsFixSent: 1, reviewAwaitingTemplate: 0 });
    expect(await stateOf(due.id)).toBe(true);
    expect(await stateOf(early.id)).toBe(false);
    const sent = await notices(due.userId);
    expect(sent.length).toBeGreaterThan(0);
    for (const notice of sent) {
      expect(notice.template_code).toBe(NEEDS_FIX_TEMPLATE);
      expect(notice.params).toEqual({ fix_step: 'photo' });
      expect(notice.dedupe_key).toStartWith(`badge_fix_reminder:${due.id}:`);
    }
    expect(await notices(early.userId)).toHaveLength(0);
    expect(await notices(done.userId)).toHaveLength(0);
    // A second run, or a second worker, sends nothing more.
    const again = await sendBadgeReminders(worker, { onlyUsers: [due.userId] });
    expect(again.needsFixSent).toBe(0);
    expect(await notices(due.userId)).toHaveLength(sent.length);
  });

  test('a new round of fixes gets its own reminder', async () => {
    const app = await application({ status: 'needs_fix', hoursAgo: 25 });
    await sendBadgeReminders(worker, { onlyUsers: [app.userId] });
    const first = (await notices(app.userId)).length;
    // The next fix request clears reminder_sent_at (the review decision, rule 14).
    await worker.sql`
      UPDATE badge_applications SET reminder_sent_at = NULL, decided_at = now() - interval '26 hours'
       WHERE id = ${app.id}`;
    expect((await sendBadgeReminders(worker, { onlyUsers: [app.userId] })).needsFixSent).toBe(1);
    expect(await notices(app.userId)).toHaveLength(first * 2);
  });

  test('review: due after the seeded 12 hours, but only counted while its template is not seeded (GAP-MOD06-24)', async () => {
    const submitted = await application({ status: 'submitted', hoursAgo: 13 });
    const inReview = await application({ status: 'in_review', hoursAgo: 13 });
    const early = await application({ status: 'in_review', hoursAgo: 11 });
    const scope = [submitted.userId, inReview.userId, early.userId];
    const outcome = await sendBadgeReminders(worker, { onlyUsers: scope });
    expect(outcome).toEqual({ needsFixSent: 0, reviewAwaitingTemplate: 2 });
    for (const app of [submitted, inReview, early]) {
      // Not marked: the reminder goes once the template exists.
      expect(await stateOf(app.id)).toBe(false);
      expect(await notices(app.userId)).toHaveLength(0);
    }
  });

  test('one reminder only: sent already, or fixed meanwhile, between the scan and the send', async () => {
    const sentFirst = await application({ status: 'needs_fix', hoursAgo: 25 });
    // Another worker stamped it after this run's scan.
    await worker.sql`UPDATE badge_applications SET reminder_sent_at = now() WHERE id = ${sentFirst.id}`;
    expect(await remindNeedsFix(worker, sentFirst.id)).toBe(false);
    expect(await notices(sentFirst.userId)).toHaveLength(0);
    // The member fixed it after the scan.
    const fixed = await application({ status: 'needs_fix', hoursAgo: 25 });
    await worker.sql`
      UPDATE badge_applications SET status = 'submitted', fix_step = NULL WHERE id = ${fixed.id}`;
    expect(await remindNeedsFix(worker, fixed.id)).toBe(false);
    expect(await notices(fixed.userId)).toHaveLength(0);
    expect(await stateOf(fixed.id)).toBe(false);
    // Two at once: one outbox send.
    const raced = await application({ status: 'needs_fix', hoursAgo: 25 });
    const results = await Promise.all([
      remindNeedsFix(worker, raced.id),
      remindNeedsFix(worker, raced.id),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const once = (await notices(raced.userId)).length;
    expect(once).toBeGreaterThan(0);
    expect(await remindNeedsFix(worker, raced.id)).toBe(false);
    expect(await notices(raced.userId)).toHaveLength(once);
  });

  test('a stopping worker ends the run; the job logs its outcome', async () => {
    const app = await application({ status: 'needs_fix', hoursAgo: 25 });
    const aborted = new AbortController();
    aborted.abort();
    expect(
      (await sendBadgeReminders(worker, { signal: aborted.signal, onlyUsers: [app.userId] }))
        .needsFixSent,
    ).toBe(0);
    expect(badgeReminders.name).toBe('badge.reminders');
    const logger = recordingLogger();
    await badgeReminders.handle({}, { database: worker, logger, signal: aborted.signal });
    expect(logger.lines.at(-1)?.message).toBe('badge.reminders finished');
  });
});

describe('the reminder delays', () => {
  test('a whole number of hours within each key’s bounds, else the job fails', () => {
    expect(parseReminderHours(REVIEW_REMINDER_KEY, 12)).toBe(12);
    expect(parseReminderHours(NEEDS_FIX_REMINDER_KEY, 168)).toBe(168);
    for (const [key, value] of [
      [REVIEW_REMINDER_KEY, 73],
      [REVIEW_REMINDER_KEY, 0],
      [NEEDS_FIX_REMINDER_KEY, 169],
      [NEEDS_FIX_REMINDER_KEY, 1.5],
      [NEEDS_FIX_REMINDER_KEY, '24'],
      [REVIEW_REMINDER_KEY, null],
    ] as const) {
      expect(() => parseReminderHours(key, value)).toThrow(key);
    }
    expect(parseReminderHours('other.key', 100)).toBe(100);
  });
});
