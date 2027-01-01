import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { autodecide, badgeAutodecide } from './badge-autodecide';

// badge.autodecide as app_worker (MOD-06-WRK-01, P-0418, TRX-230; GAP-MOD06-26). Every run is limited
// to this file's own applications (`onlyIds`): the database is shared in CI. The rules key is set
// per test and put back to not set. Approved members, their applications and cases stay, because
// `moderation_actions` is append-only and references them; everything else is removed after.

const run = crypto.randomUUID().slice(0, 8);
const RULES = {
  require_liveness_pass: true,
  max_duplicate_face_confidence: 0.5,
  min_device_integrity: 'meets_device',
};

describe.skipIf(!databaseTestsReady)('badge.autodecide', () => {
  let db: Database;
  /** Config is changed as the owner: the worker only reads it (migration 0095). */
  let configOwner: Database;
  let n = 0;
  let staffId = '';

  const setConfig = (key: string, value: unknown) =>
    configOwner.db.execute(sql`
      UPDATE remote_config SET value = ${JSON.stringify(value)}::jsonb WHERE key = ${key}`);

  beforeAll(async () => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    configOwner = createDatabase({
      url: migrationUrl ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
    const [staff] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status)
      VALUES (${`bad-staff-${run}@example.test`}, 'Synthetic Staff', 'Synthetic', 'invited')
      RETURNING id::text AS id`);
    staffId = staff!.id;
  });
  afterAll(async () => {
    await setConfig('badge.autodecide_rules', null);
    await setConfig('badge.qa_sample_percent', null);
    const mine = sql`(SELECT id FROM users WHERE email LIKE ${`bad.${run}.%`})`;
    const kept = sql`(SELECT target_user_id FROM moderation_actions WHERE target_user_id IN ${mine})`;
    const free = sql`(SELECT id FROM users WHERE id IN ${mine} AND id NOT IN ${kept})`;
    await db.db.execute(sql`
      DELETE FROM moderation_cases WHERE source_table = 'badge_applications'
         AND source_id IN (SELECT id FROM badge_applications WHERE user_id IN ${free})`);
    await db.db.execute(sql`
      DELETE FROM moderation_cases WHERE source_table = 'new_device_challenges'
         AND subject_user_id IN ${free}`);
    await db.db.execute(
      sql`DELETE FROM identity_links WHERE user_id IN ${free} OR linked_user_id IN ${free}`,
    );
    await db.db.execute(sql`DELETE FROM badge_applications WHERE user_id IN ${free}`);
    await db.db.execute(sql`DELETE FROM transactions WHERE user_id IN ${free}`);
    await db.db.execute(sql`DELETE FROM users WHERE id IN ${free}`);
    await db.db.execute(sql`
      UPDATE moderation_cases SET claimed_by = NULL WHERE claimed_by = ${staffId}::uuid`);
    await db.db.execute(sql`DELETE FROM admin_users WHERE id = ${staffId}::uuid`);
    await db.close();
    await configOwner.close();
  });

  const member = async (status = 'active') => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`bad.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t,
              10, 'NG')
      RETURNING id::text AS id`);
    return row!.id;
  };
  const paid = async (userId: string) => {
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${userId}::uuid, p.product_id, p.id, p.provider, ${`bad-${crypto.randomUUID()}`},
             ${`bad-${crypto.randomUUID()}`}, 'purchase', 'succeeded', p.amount_usd_cents, 'store',
             'sandbox'
        FROM prices p JOIN products pr ON pr.id = p.product_id
       WHERE pr.code = 'black_badge' AND p.provider = 'app_store'
       ORDER BY p.version DESC LIMIT 1
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** A submitted application with its queued review case, as #415's submit leaves it. */
  const submitted = async (userId: string) => {
    const [app] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO badge_applications (user_id, status, submitted_at, sla_due_at,
                                      payment_transaction_id, trigger_surface)
      VALUES (${userId}::uuid, 'submitted', now(), now() + interval '24 hours',
              ${await paid(userId)}::uuid, 'like')
      RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    status, sla_due_at)
      VALUES ('badge_review', ${userId}::uuid, 'badge_applications', ${app!.id}::uuid, 'NG',
              'queued', now() + interval '24 hours')`);
    return app!.id;
  };
  const liveness = (userId: string, appId: string, status: string, manual = false) =>
    db.db.execute(sql`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                     badge_application_id, sent_to_manual_review)
      VALUES (${userId}::uuid, 'synthetic', ${crypto.randomUUID()}, 1,
              ${status}::verification_result_t, ${appId}::uuid, ${manual})`);
  const device = (
    userId: string,
    verdict: string,
    extra: { revoked?: boolean; daysAgo?: number } = {},
  ) =>
    db.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, integrity_verdict, last_seen_at,
                           revoked_at)
      VALUES (${userId}::uuid, sha256(${crypto.randomUUID()}::bytea), 'ios', ${verdict},
              now() - make_interval(days => ${extra.daysAgo ?? 0}),
              ${extra.revoked ? sql`now()` : sql`NULL`})`);
  const faceLink = (a: string, b: string, confidence: number, review = 'unreviewed') =>
    db.db.execute(sql`
      INSERT INTO identity_links (user_id, linked_user_id, link_type, confidence, review_status)
      VALUES (LEAST(${a}::uuid, ${b}::uuid), GREATEST(${a}::uuid, ${b}::uuid), 'face',
              ${confidence}, ${review})`);
  /** A member whose application passes every rule: liveness passed, a strong device, no links. */
  const clean = async () => {
    const userId = await member();
    const appId = await submitted(userId);
    await liveness(userId, appId, 'pass');
    await device(userId, 'meets_strong');
    return { userId, appId };
  };
  const state = async (appId: string) => {
    const [row] = await db.db.execute<{
      status: string;
      risk: number | null;
      auto: boolean;
      case_status: string;
      case_auto: boolean;
      sampled: boolean;
    }>(sql`
      SELECT b.status::text AS status, b.risk_score::float8 AS risk, b.auto_decided AS auto,
             c.status::text AS case_status, c.auto_decided AS case_auto, c.sampled_for_qa AS sampled
        FROM badge_applications b
        JOIN moderation_cases c ON c.source_table = 'badge_applications' AND c.source_id = b.id
       WHERE b.id = ${appId}::uuid`);
    return row!;
  };
  const decide = (ids: string[], extra: { random?: () => number } = {}) =>
    autodecide(db, { logger: recordingLogger(), onlyIds: ids, ...extra });

  test('rules not set: nothing is looked at, the case stays with the reviewers', async () => {
    await setConfig('badge.autodecide_rules', null);
    const { appId } = await clean();
    expect(await decide([appId])).toEqual({ off: true, evaluated: 0, approved: 0, failed: 0 });
    expect(await state(appId)).toMatchObject({
      status: 'submitted',
      risk: null,
      case_status: 'queued',
    });
    // The job itself with the rules off: a run that decides nothing.
    const logger = recordingLogger();
    await badgeAutodecide.handle({}, { database: db, logger });
    expect(logger.lines.at(-1)).toMatchObject({
      message: 'badge auto-decision run',
      fields: { off: true, evaluated: 0 },
    });
  });

  test('every rule passes: approved automatically, verified, N12 queued, audited as the system', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const { userId, appId } = await clean();
    expect(await decide([appId])).toEqual({ off: false, evaluated: 1, approved: 1, failed: 0 });
    expect(await state(appId)).toMatchObject({
      status: 'approved',
      risk: 0,
      auto: true,
      case_status: 'decided',
      case_auto: true,
      sampled: false,
    });
    const [after] = await db.db.execute<{
      verified: boolean;
      role: string;
      n12: number;
      actions: number;
    }>(sql`
      SELECT u.is_verified AS verified, u.role::text AS role,
             (SELECT count(*)::int FROM notifications
               WHERE template_code = 'N12' AND dedupe_key LIKE ${`badge:${appId}:approved:%`}) AS n12,
             (SELECT count(*)::int FROM moderation_actions
               WHERE target_id = ${appId}::uuid AND actor_kind = 'system' AND action = 'approve_badge')
               AS actions
        FROM users u WHERE u.id = ${userId}::uuid`);
    expect(after).toMatchObject({ verified: true, role: 'ACTIVE', actions: 1 });
    expect(after!.n12).toBeGreaterThan(0);
  });

  test('each approval tells its member after the commit; one left to a reviewer does not (GAP-MOD06-18, P-0960)', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const approvedApp = await clean();
    const leftUser = await member();
    const leftApp = await submitted(leftUser);
    await device(leftUser, 'meets_strong'); // no liveness pass: a reviewer decides
    const told: { memberId: string; status: string }[] = [];
    const outcome = await autodecide(db, {
      logger: recordingLogger(),
      onlyIds: [approvedApp.appId, leftApp],
      // Read on another connection: the approval is committed by the time the member is told.
      notify: async (memberId) => {
        const [row] = await db.db.execute<{ status: string }>(sql`
          SELECT status::text AS status FROM badge_applications WHERE user_id = ${memberId}::uuid`);
        told.push({ memberId, status: row!.status });
      },
    });
    expect(outcome).toMatchObject({ evaluated: 2, approved: 1 });
    expect(told).toEqual([{ memberId: approvedApp.userId, status: 'approved' }]);
  });

  test('a rule not met: left to a reviewer, marked evaluated, not looked at again', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const userId = await member();
    const appId = await submitted(userId);
    await device(userId, 'meets_strong');
    // No liveness session: the required pass is missing.
    expect(await decide([appId])).toMatchObject({ evaluated: 1, approved: 0 });
    expect(await state(appId)).toMatchObject({
      status: 'submitted',
      risk: 0,
      case_status: 'queued',
    });
    expect(await decide([appId])).toMatchObject({ evaluated: 0 });
  });

  test('a case a reviewer has claimed is never taken', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const { appId } = await clean();
    await db.db.execute(sql`
      UPDATE moderation_cases SET status = 'claimed', claimed_by = ${staffId}::uuid, claimed_at = now()
       WHERE source_id = ${appId}::uuid`);
    expect(await decide([appId])).toMatchObject({ evaluated: 0 });
    expect((await state(appId)).risk).toBeNull();
  });

  test('a duplicate face at or above the threshold: a reviewer, with its confidence as the risk', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const { userId, appId } = await clean();
    await faceLink(userId, await member(), 0.72);
    expect(await decide([appId])).toMatchObject({ approved: 0 });
    expect(await state(appId)).toMatchObject({ status: 'submitted', risk: 0.72 });
  });

  test('a device below the required verdict: a reviewer', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const userId = await member();
    const appId = await submitted(userId);
    await liveness(userId, appId, 'pass');
    await device(userId, 'meets_basic');
    expect(await decide([appId])).toMatchObject({ approved: 0 });
    expect((await state(appId)).status).toBe('submitted');
  });

  test('a failed liveness session is not a pass; the newest device decides', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const failed = await member();
    const failedApp = await submitted(failed);
    await liveness(failed, failedApp, 'fail');
    await device(failed, 'meets_strong');
    const weakNow = await member();
    const weakApp = await submitted(weakNow);
    await liveness(weakNow, weakApp, 'pass');
    await device(weakNow, 'meets_strong');
    await db.db.execute(sql`
      UPDATE devices SET last_seen_at = now() - interval '30 days' WHERE user_id = ${weakNow}::uuid`);
    await device(weakNow, 'failed');
    expect(await decide([failedApp, weakApp])).toMatchObject({ evaluated: 2, approved: 0 });
  });

  test('only submitted applications are looked at', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const { appId } = await clean();
    await db.db.execute(sql`
      UPDATE badge_applications
         SET status = 'needs_fix', fix_step = 'vibe', decided_at = now(),
             decision_reason_code = 'synthetic', member_message_key = 'badge.fix.synthetic'
       WHERE id = ${appId}::uuid`);
    expect(await decide([appId])).toMatchObject({ evaluated: 0 });
    expect((await state(appId)).risk).toBeNull();
  });

  test('an application locked elsewhere is skipped, not waited for', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const { appId } = await clean();
    await db.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM badge_applications WHERE id = ${appId}::uuid FOR UPDATE`);
      const outcome = await Promise.race([
        // A second actor on purpose (P-1411): it must skip the row locked here.
        outsideTransaction(() => decide([appId])),
        new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 2000)),
      ]);
      expect(outcome).toMatchObject({ evaluated: 0 });
    });
    // Free again: decided on the next run.
    expect(await decide([appId])).toMatchObject({ approved: 1 });
  });

  test('a device verdict of unavailable is unknown: a reviewer, not an approval', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const userId = await member();
    const appId = await submitted(userId);
    await liveness(userId, appId, 'pass');
    await device(userId, 'unavailable');
    expect(await decide([appId])).toMatchObject({ evaluated: 1, approved: 0 });
    expect((await state(appId)).status).toBe('submitted');
  });

  test('a revoked device is ignored: the newest active one decides', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const userId = await member();
    const appId = await submitted(userId);
    await liveness(userId, appId, 'pass');
    await device(userId, 'meets_strong', { daysAgo: 10 });
    await device(userId, 'failed', { revoked: true });
    expect(await decide([appId])).toMatchObject({ approved: 1 });
  });

  test('a queued case still carrying a claimer is not taken', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    const { appId } = await clean();
    await db.db.execute(sql`
      UPDATE moderation_cases SET claimed_by = ${staffId}::uuid WHERE source_id = ${appId}::uuid`);
    expect(await decide([appId])).toMatchObject({ evaluated: 0 });
    expect((await state(appId)).risk).toBeNull();
  });

  test('hard stop 1: a face link to a banned account, or manual review, whatever the rules', async () => {
    // The most lenient rules: any face link confidence below 1 would pass.
    await setConfig('badge.autodecide_rules', { max_duplicate_face_confidence: 1 });
    const banned = await clean();
    await faceLink(banned.userId, await member('banned'), 0.1);
    const manual = await clean();
    await liveness(manual.userId, manual.appId, 'pass', true);
    const confirmed = await clean();
    await faceLink(confirmed.userId, await member(), 0.1, 'confirmed');
    // An active account whose face template is kept for a ban.
    const retained = await clean();
    const kept = await member();
    await db.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, retained_for_ban)
      VALUES (${kept}::uuid, 'synthetic', decode('00', 'hex'), true)`);
    await faceLink(retained.userId, kept, 0.1);
    const ids = [banned.appId, manual.appId, confirmed.appId, retained.appId];
    expect(await decide(ids)).toMatchObject({ evaluated: 4, approved: 0 });
    for (const id of ids) {
      expect((await state(id)).status).toBe('submitted');
    }
  });

  test('hard stop 2: a fraud flag on the member, whatever the rules', async () => {
    await setConfig('badge.autodecide_rules', { max_duplicate_face_confidence: 1 });
    const { userId, appId } = await clean();
    await db.db.execute(sql`
      INSERT INTO badge_applications (user_id, status, submitted_at, payment_transaction_id, is_fraud)
      VALUES (${userId}::uuid, 'withdrawn', now() - interval '60 days', ${await paid(userId)}::uuid, true)`);
    expect(await decide([appId])).toMatchObject({ approved: 0 });
    expect((await state(appId)).status).toBe('submitted');
    // A fraud review case opened from a device challenge ("not me") counts too.
    const other = await clean();
    const [fraudCase] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status,
                                    sla_due_at)
      VALUES ('safety_escalation', ${other.userId}::uuid, 'new_device_challenges',
              ${crypto.randomUUID()}::uuid, 'queued', now() + interval '24 hours')
      RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO new_device_challenges (user_id, device_id, fraud_review_case_id)
      SELECT ${other.userId}::uuid, id, ${fraudCase!.id}::uuid FROM devices
       WHERE user_id = ${other.userId}::uuid LIMIT 1`);
    expect(await decide([other.appId])).toMatchObject({ approved: 0 });
    expect((await state(other.appId)).status).toBe('submitted');
  });

  test('QA sampling follows badge.qa_sample_percent; an error leaves that application for the next run', async () => {
    await setConfig('badge.autodecide_rules', RULES);
    await setConfig('badge.qa_sample_percent', 50);
    const first = await clean();
    const second = await clean();
    let calls = 0;
    const random = () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return 0.1;
    };
    expect(await decide([first.appId, second.appId], { random })).toEqual({
      off: false,
      evaluated: 1,
      approved: 1,
      failed: 1,
    });
    // The failed one rolled back whole; the next run decides it.
    expect(await state(first.appId)).toMatchObject({ status: 'submitted', risk: null });
    expect(await state(second.appId)).toMatchObject({ status: 'approved', sampled: true });
    expect(await decide([first.appId], { random: () => 0.9 })).toMatchObject({ approved: 1 });
    expect(await state(first.appId)).toMatchObject({ status: 'approved', sampled: false });
    await setConfig('badge.qa_sample_percent', null);
  });
});
