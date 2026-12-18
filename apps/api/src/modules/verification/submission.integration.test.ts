import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import {
  ensureDraft,
  markStepDone,
  postgresSubmissionStore,
  badgePaymentFor,
  readerBadgePayment,
  sandboxBadgePayment,
  type BadgePayment,
} from './index';

// MOD-06-API-05 on PostgreSQL (P-0415, TRX-224): submit, status and fix, the A12 review case they
// open, and the `BadgePayment` contract every adapter keeps. Every row is this run's own and
// removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error.code;
    throw error;
  }
  return 'resolved';
};

describe.skipIf(!memberUrl || !adminUrl)('badge submit, status and fix on PostgreSQL', () => {
  let database: Database;
  let admin: Database;
  let n = 0;
  let staffId = '';
  let slaHours = 24;

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    const [staff] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status)
      VALUES (${`bsub-staff-${run}@example.test`}, 'Synthetic Staff', 'Synthetic', 'invited')
      RETURNING id::text AS id`);
    staffId = staff!.id;
    const [config] = await admin.db.execute<{ value: unknown }>(sql`
      SELECT value FROM remote_config WHERE key = 'badge.sla_hours'`);
    if (typeof config?.value === 'number') slaHours = config.value;
  });
  afterAll(async () => {
    const mine = sql`(SELECT id FROM users WHERE email LIKE ${`bsub.${run}.%`})`;
    const apps = sql`(SELECT id FROM badge_applications WHERE user_id IN ${mine})`;
    await admin.db.execute(sql`
      DELETE FROM moderation_cases WHERE source_table = 'badge_applications' AND source_id IN ${apps}`);
    await admin.db.execute(
      sql`UPDATE badge_applications SET refund_id = NULL WHERE user_id IN ${mine}`,
    );
    await admin.db.execute(sql`
      DELETE FROM refunds WHERE transaction_id IN (SELECT id FROM transactions WHERE user_id IN ${mine})`);
    await admin.db.execute(sql`DELETE FROM badge_applications WHERE user_id IN ${mine}`);
    await admin.db.execute(sql`DELETE FROM transactions WHERE user_id IN ${mine}`);
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`bsub.${run}.%`}`);
    await admin.db.execute(sql`DELETE FROM admin_users WHERE id = ${staffId}::uuid`);
    await database.close();
    await admin.close();
  });

  const member = async (bio: string | null = 'Synthetic bio') => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`bsub.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, 'NG')
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, bio)
      VALUES (${row!.id}::uuid, ${`Sub${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term', ${bio})`);
    return row!.id;
  };
  /** An accepted main photo, replacing any earlier main slot. */
  const mainPhoto = async (userId: string) => {
    await admin.db.execute(sql`DELETE FROM profile_media WHERE user_id = ${userId}::uuid`);
    const [media] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${userId}::uuid, 'photo', ${`q/${run}/${crypto.randomUUID()}`}, 'image/jpeg', 100,
              'active', 'match', 'approved')
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${userId}::uuid, ${media!.id}::uuid, 'photo', 1, true)`);
  };
  const step = (userId: string, s: Parameters<typeof markStepDone>[2]) =>
    withMemberTx(database, userId, (tx) => markStepDone(tx, userId, s));
  /** A member with a draft on which every step but pay is done. */
  const ready = async () => {
    const userId = await member();
    await mainPhoto(userId);
    await withMemberTx(database, userId, (tx) =>
      ensureDraft(tx, userId, { trigger_surface: 'like' }),
    );
    for (const s of ['phone', 'consent', 'face_check', 'vibe'] as const) await step(userId, s);
    return userId;
  };
  /** A succeeded (or other status) Black Badge store purchase written as billing would. */
  const purchase = async (userId: string, status = 'succeeded') => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${userId}::uuid, p.product_id, p.id, p.provider, ${`bsub-${crypto.randomUUID()}`},
             ${`bsub-${crypto.randomUUID()}`}, 'purchase', ${status}::transaction_status_t,
             p.amount_usd_cents, 'store', 'sandbox'
        FROM prices p JOIN products pr ON pr.id = p.product_id
       WHERE pr.code = 'black_badge' AND p.provider = 'app_store'
       ORDER BY p.version DESC LIMIT 1
      RETURNING id::text AS id`);
    return row!.id;
  };
  const applicationOf = async (userId: string) => {
    const [row] = await admin.db.execute<{
      id: string;
      status: string;
      payment_transaction_id: string | null;
      sla_hours: number | null;
      sla_due_at: string | null;
    }>(sql`
      SELECT id::text AS id, status::text AS status,
             payment_transaction_id::text AS payment_transaction_id,
             extract(epoch FROM sla_due_at - submitted_at) / 3600 AS sla_hours,
             sla_due_at::text AS sla_due_at
        FROM badge_applications WHERE user_id = ${userId}::uuid
       ORDER BY started_at DESC LIMIT 1`);
    return row!;
  };
  const caseOf = async (applicationId: string) => {
    const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT kind::text AS kind, subject_user_id::text AS subject, priority, country::text AS country,
             status::text AS status, sla_due_at::text AS sla_due_at, claimed_by::text AS claimed_by,
             claimed_at, decided_at IS NOT NULL AS decided, decision::text AS decision
        FROM moderation_cases
       WHERE source_table = 'badge_applications' AND source_id = ${applicationId}::uuid`);
    return row;
  };
  const sandbox = () => postgresSubmissionStore(database, sandboxBadgePayment());
  const reader = () => postgresSubmissionStore(database, readerBadgePayment());
  /** A12's needs-fix decision as MOD-06-API-07 writes it, with the case decided and claimed. */
  const needsFix = async (userId: string, fixStep: string) => {
    const app = await applicationOf(userId);
    await admin.db.execute(sql`
      UPDATE badge_applications
         SET status = 'needs_fix', fix_step = ${fixStep}::badge_step_t,
             steps_done = array_remove(steps_done, ${fixStep}::badge_step_t),
             current_step = ${fixStep}::badge_step_t, decided_at = now(), reminder_sent_at = now(),
             decision_reason_code = 'synthetic', member_message_key = 'badge.fix.synthetic'
       WHERE id = ${app.id}::uuid`);
    await admin.db.execute(sql`
      UPDATE moderation_cases
         SET status = 'decided', decided_at = now(), decision = 'badge_needs_fix',
             claimed_by = ${staffId}::uuid, claimed_at = now()
       WHERE source_table = 'badge_applications' AND source_id = ${app.id}::uuid`);
    return app.id;
  };

  test('submit: submitted, paid, SLA from badge.sla_hours, case queued, role PENDING_REVIEW', async () => {
    const userId = await ready();
    const { application } = await sandbox().submit(userId);
    expect(application).toMatchObject({ status: 'submitted', current_step: 'pay' });
    expect(application.steps_done).toContain('pay');
    expect(application.submitted_at).not.toBeNull();
    const row = await applicationOf(userId);
    expect(Number(row.sla_hours)).toBe(slaHours);
    const [paid] = await admin.db.execute<{ environment: string; status: string }>(sql`
      SELECT environment, status::text AS status FROM transactions
       WHERE id = ${row.payment_transaction_id}::uuid AND user_id = ${userId}::uuid`);
    expect(paid).toEqual({ environment: 'sandbox', status: 'succeeded' });
    expect(await caseOf(row.id)).toMatchObject({
      kind: 'badge_review',
      subject: userId,
      priority: 3,
      country: 'NG',
      status: 'queued',
      sla_due_at: row.sla_due_at,
      claimed_by: null,
    });
    const [user] = await admin.db.execute<{ role: string; history: number }>(sql`
      SELECT role::text AS role,
             (SELECT count(*)::int FROM role_history
               WHERE user_id = ${userId}::uuid AND to_role = 'PENDING_REVIEW') AS history
        FROM users WHERE id = ${userId}::uuid`);
    expect(user).toEqual({ role: 'PENDING_REVIEW', history: 1 });
    // A second submit: already submitted, nothing more charged.
    expect(await refusal(sandbox().submit(userId))).toBe('badge_already_submitted');
    const [count] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM transactions WHERE user_id = ${userId}::uuid`);
    expect(count!.n).toBe(1);
  });

  test('the SLA follows badge.sla_hours as set in A24, at submit and in status', async () => {
    const userId = await ready();
    await admin.db.execute(
      sql`UPDATE remote_config SET value = '36'::jsonb WHERE key = 'badge.sla_hours'`,
    );
    try {
      await sandbox().submit(userId);
      expect(Number((await applicationOf(userId)).sla_hours)).toBe(36);
      expect((await sandbox().status(userId)).sla_hours).toBe(36);
    } finally {
      await admin.db.execute(sql`
        UPDATE remote_config SET value = ${String(slaHours)}::jsonb WHERE key = 'badge.sla_hours'`);
    }
  });

  test('two submits at once: one is submitted, the other is refused', async () => {
    const userId = await ready();
    const results = await Promise.allSettled([sandbox().submit(userId), sandbox().submit(userId)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as ProblemError).code).toBe('badge_already_submitted');
  });

  test('steps not done: refused before payment, nothing written', async () => {
    const none = await member();
    expect(await refusal(sandbox().submit(none))).toBe('badge_steps_incomplete');
    const userId = await member();
    await mainPhoto(userId);
    await withMemberTx(database, userId, (tx) =>
      ensureDraft(tx, userId, { trigger_surface: 'like' }),
    );
    for (const s of ['phone', 'consent', 'face_check'] as const) await step(userId, s);
    expect(await refusal(sandbox().submit(userId))).toBe('badge_steps_incomplete');
    // A bio of spaces only is no about step.
    const blank = await ready();
    await admin.db.execute(sql`UPDATE profiles SET bio = '  ' WHERE user_id = ${blank}::uuid`);
    expect(await refusal(sandbox().submit(blank))).toBe('badge_steps_incomplete');
    const [written] = await admin.db.execute<{ tx: number; cases: number }>(sql`
      SELECT (SELECT count(*)::int FROM transactions WHERE user_id IN (${userId}::uuid, ${blank}::uuid)) AS tx,
             (SELECT count(*)::int FROM moderation_cases
               WHERE subject_user_id IN (${userId}::uuid, ${blank}::uuid)) AS cases`);
    expect(written).toEqual({ tx: 0, cases: 0 });
    expect((await applicationOf(userId)).status).toBe('draft');
  });

  test('402 payment_required without a purchase; a real purchase pays; no purchase is reused', async () => {
    const userId = await ready();
    expect(await refusal(reader().submit(userId))).toBe('payment_required');
    expect((await applicationOf(userId)).status).toBe('draft');
    // A failed purchase does not pay.
    await purchase(userId, 'failed');
    expect(await refusal(reader().submit(userId))).toBe('payment_required');
    const paid = await purchase(userId);
    await reader().submit(userId);
    expect((await applicationOf(userId)).payment_transaction_id).toBe(paid);
    // That purchase is held: the member's next application needs a new one.
    await admin.db.execute(sql`
      UPDATE badge_applications SET status = 'withdrawn' WHERE user_id = ${userId}::uuid`);
    await withMemberTx(database, userId, (tx) =>
      ensureDraft(tx, userId, { trigger_surface: 'like' }),
    );
    for (const s of ['phone', 'consent', 'face_check', 'vibe'] as const) await step(userId, s);
    expect(await refusal(reader().submit(userId))).toBe('payment_required');
    // Status shows the open application, not the older closed one.
    expect((await reader().status(userId)).status).toBe('draft');
  });

  test('a restricted member is refused 403 restricted', async () => {
    const userId = await ready();
    await admin.db.execute(sql`UPDATE users SET status = 'restricted' WHERE id = ${userId}::uuid`);
    expect(await refusal(sandbox().submit(userId))).toBe('restricted');
    expect((await applicationOf(userId)).status).toBe('draft');
  });

  test('production reads real purchases only: no purchase is 402, and no sandbox purchase is minted', async () => {
    const userId = await ready();
    const store = postgresSubmissionStore(database, badgePaymentFor('production'));
    expect(await refusal(store.submit(userId))).toBe('payment_required');
    expect((await applicationOf(userId)).status).toBe('draft');
    // record_sandbox_badge_purchase() is never called: no transaction exists for the member.
    const [count] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM transactions WHERE user_id = ${userId}::uuid`);
    expect(count?.n).toBe(0);
  });

  test('fix a recorded step: refused until redone, then submitted again, case re-queued, no charge', async () => {
    const userId = await ready();
    await sandbox().submit(userId);
    const first = await applicationOf(userId);
    const appId = await needsFix(userId, 'vibe');
    expect(await refusal(sandbox().fix(userId))).toBe('badge_steps_incomplete');
    await step(userId, 'vibe');
    const { application } = await sandbox().fix(userId);
    expect(application.status).toBe('submitted');
    const after = await applicationOf(userId);
    expect(after.payment_transaction_id).toBe(first.payment_transaction_id);
    expect(after.sla_due_at! > first.sla_due_at!).toBe(true);
    expect(await caseOf(appId)).toMatchObject({
      status: 'queued',
      claimed_by: null,
      claimed_at: null,
      sla_due_at: after.sla_due_at,
      // The earlier decision stays as history.
      decided: true,
      decision: 'badge_needs_fix',
    });
    const [count] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM transactions WHERE user_id = ${userId}::uuid`);
    expect(count!.n).toBe(1);
    // The needs-fix reminder was sent; back in review, the review reminder may follow.
    const [reminder] = await admin.db.execute<{ sent: boolean }>(sql`
      SELECT reminder_sent_at IS NOT NULL AS sent FROM badge_applications WHERE id = ${appId}::uuid`);
    expect(reminder!.sent).toBe(false);
    // Back in review: the old fix step and message are not shown, and fixing again is refused.
    expect(await sandbox().status(userId)).toMatchObject({
      status: 'submitted',
      fix_step: null,
      member_message_key: null,
    });
    expect(await refusal(sandbox().fix(userId))).toBe('illegal_state');
  });

  test('fix photo: the accepted photo from before the decision is not enough; a new one is', async () => {
    const userId = await ready();
    await sandbox().submit(userId);
    await needsFix(userId, 'photo');
    expect(await refusal(sandbox().fix(userId))).toBe('badge_steps_incomplete');
    await mainPhoto(userId);
    expect((await sandbox().fix(userId)).application.status).toBe('submitted');
  });

  test('fix about: a profile change after the decision redoes it', async () => {
    const userId = await ready();
    await sandbox().submit(userId);
    await needsFix(userId, 'about');
    expect(await refusal(sandbox().fix(userId))).toBe('badge_steps_incomplete');
    await admin.db.execute(
      sql`UPDATE profiles SET bio = 'A new bio' WHERE user_id = ${userId}::uuid`,
    );
    expect((await sandbox().fix(userId)).application.status).toBe('submitted');
  });

  test('fix outside needs_fix is illegal_state', async () => {
    expect(await refusal(sandbox().fix(await member()))).toBe('illegal_state');
    const userId = await ready();
    expect(await refusal(sandbox().fix(userId))).toBe('illegal_state');
    await sandbox().submit(userId);
    expect(await refusal(sandbox().fix(userId))).toBe('illegal_state');
  });

  test('status: 404 with none; submitted; needs_fix with its step and message', async () => {
    expect(await refusal(sandbox().status(await member()))).toBe('not_found');
    const userId = await ready();
    expect(await sandbox().status(userId)).toEqual({
      status: 'draft',
      fix_step: null,
      member_message_key: null,
      sla_hours: slaHours,
      refund: null,
      pending_action: null,
    });
    await sandbox().submit(userId);
    expect((await sandbox().status(userId)).status).toBe('submitted');
    await needsFix(userId, 'vibe');
    expect(await sandbox().status(userId)).toMatchObject({
      status: 'needs_fix',
      fix_step: 'vibe',
      member_message_key: 'badge.fix.synthetic',
    });
  });

  test('status after not approved: the refund state from the refund row, or none', async () => {
    const userId = await ready();
    await sandbox().submit(userId);
    const app = await applicationOf(userId);
    await admin.db.execute(sql`
      UPDATE badge_applications
         SET status = 'not_approved', decided_at = now(), decision_reason_code = 'synthetic',
             member_message_key = 'badge.not_approved.synthetic'
       WHERE id = ${app.id}::uuid`);
    expect(await sandbox().status(userId)).toMatchObject({
      status: 'not_approved',
      fix_step: null,
      member_message_key: 'badge.not_approved.synthetic',
      refund: { state: 'none', provider: null, apple_guidance: false },
    });
    const [refund] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by)
      VALUES (${app.payment_transaction_id}::uuid, 100, 'badge_not_approved', 'processing', 'system')
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      UPDATE badge_applications SET refund_id = ${refund!.id}::uuid WHERE id = ${app.id}::uuid`);
    expect((await sandbox().status(userId)).refund).toEqual({
      state: 'pending',
      provider: 'app_store',
      apple_guidance: true,
    });
    await admin.db.execute(
      sql`UPDATE refunds SET status = 'succeeded' WHERE id = ${refund!.id}::uuid`,
    );
    expect((await sandbox().status(userId)).refund?.state).toBe('succeeded');
  });

  // The contract every `BadgePayment` adapter keeps (MOD-10's included).
  for (const [name, make] of [
    ['reader', readerBadgePayment],
    ['sandbox', sandboxBadgePayment],
  ] as [string, () => BadgePayment][]) {
    test(`BadgePayment contract (${name}): only the member's own free, succeeded purchase pays`, async () => {
      const payment = make();
      const userId = await ready();
      const other = await member();
      const { id: appId } = await applicationOf(userId);
      await purchase(other);
      await purchase(userId, 'failed');
      const held = await purchase(userId);
      // `held` belongs to an older application of the member.
      await admin.db.execute(sql`
        INSERT INTO badge_applications (user_id, status, submitted_at, payment_transaction_id)
        VALUES (${userId}::uuid, 'withdrawn', now(), ${held}::uuid)`);
      const found = await withMemberTx(database, userId, (tx) =>
        payment.paidBadgeTransaction(tx, userId, appId),
      );
      if (name === 'reader') expect(found).toBeNull();
      else expect(found?.transactionId).not.toBe(held);
      const own = await purchase(userId);
      const again = await withMemberTx(database, userId, (tx) =>
        payment.paidBadgeTransaction(tx, userId, appId),
      );
      if (name === 'reader') expect(again).toEqual({ transactionId: own, provider: 'app_store' });
      else expect(again?.transactionId).toBe(found!.transactionId);
      // An unknown refund, and none: state none.
      const status = await withMemberTx(database, userId, (tx) =>
        Promise.all([
          payment.refundStatus(tx, null),
          payment.refundStatus(tx, crypto.randomUUID()),
        ]),
      );
      expect(status).toEqual([
        { state: 'none', provider: null, apple_guidance: false },
        { state: 'none', provider: null, apple_guidance: false },
      ]);
    });
  }
});
