import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  approveBadgeApplication,
  createDatabase,
  withAdminTx,
  withMemberTx,
  type Database,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createSessionTokens } from '../member-identity';
import type { Actor } from '../member-administration/application/member-actions-ports';
import { postgresMemberActionStore } from '../member-administration/infrastructure/member-actions-store';
import {
  markStepDone,
  postgresSubmissionStore,
  readApplicationView,
  readerBadgePayment,
} from './index';
import { postgresBadgeReviewStore } from './infrastructure/review-store';

// MOD-06 rule 23 on PostgreSQL (P-0967, TRX-742; TRX-003; MOD-05 plan §4.1 "Ask to re-verify",
// MOD-05-API-08): the admin's request opens, in one transaction, the request, its case and a new
// application at `face_check` on the member's original purchase; the member keeps their badge
// until the decision, submits after the face check with no new charge, and the approval completes
// the request. Rows that the append-only ledger points at stay, synthetic and run-tagged.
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

describe.skipIf(!memberUrl || !adminUrl)(
  'forced re-verification on PostgreSQL (MOD-06 rule 23)',
  () => {
    let database: Database;
    let admin: Database;
    let staffId = '';
    let n = 0;
    let store: ReturnType<typeof postgresMemberActionStore>;
    const actor = (): Actor => ({
      actorKind: 'admin',
      adminId: staffId,
      permissionKey: 'users.reverify',
      reason: 'the face no longer matches the photos',
    });

    beforeAll(async () => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
      const [staff] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status)
      VALUES (${`reverify-staff-${run}@example.test`}, 'Synthetic Staff', 'Synthetic', 'invited')
      RETURNING id::text AS id`);
      staffId = staff!.id;
      const sessions = createSessionTokens({
        database: admin,
        redis: {} as never,
        access: {} as never,
      });
      store = postgresMemberActionStore({ database: admin, sessions });
    });

    afterAll(async () => {
      const mine = sql`(SELECT id FROM users WHERE email LIKE ${`reverify.${run}.%`})`;
      const kept = sql`(SELECT target_user_id FROM moderation_actions WHERE target_user_id IN ${mine})`;
      await admin.db.execute(sql`
      DELETE FROM reverification_requests WHERE user_id IN ${mine} AND user_id NOT IN ${kept}`);
      await admin.db.execute(sql`
      DELETE FROM moderation_cases c WHERE c.subject_user_id IN ${mine}
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM reverification_requests r WHERE r.case_id = c.id)`);
      await admin.db.execute(sql`
      DELETE FROM badge_applications WHERE user_id IN ${mine} AND user_id NOT IN ${kept}`);
      await admin.db.execute(sql`
      DELETE FROM transactions WHERE user_id IN ${mine} AND user_id NOT IN ${kept}`);
      await admin.db.execute(sql`DELETE FROM users WHERE id IN ${mine} AND id NOT IN ${kept}`);
      await database.close();
      await admin.close();
    });

    /** A member, verified on an approved application paid by a succeeded purchase unless told. */
    const member = async (
      options: { verified?: boolean; purchase?: boolean; purchaseStatus?: string } = {},
    ) => {
      n += 1;
      const verified = options.verified ?? true;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country,
                         is_verified, verified_at, role)
      VALUES (${`reverify.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, 'NG',
              ${verified}, ${verified ? sql`now()` : sql`NULL`},
              ${verified ? 'ACTIVE' : 'BASIC'}::member_role_t)
      RETURNING id::text AS id`);
      const id = row!.id;
      await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, bio)
      VALUES (${id}::uuid, ${`Rev${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term', 'Synthetic bio')`);
      const [media] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${id}::uuid, 'photo', ${`q/${run}/${crypto.randomUUID()}`}, 'image/jpeg', 100,
              'active', 'match', 'approved')
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${id}::uuid, ${media!.id}::uuid, 'photo', 1, true)`);
      let purchaseId: string | null = null;
      if (options.purchase ?? true) {
        const [paid] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment)
        SELECT ${id}::uuid, p.product_id, p.id, p.provider, ${`rev-${crypto.randomUUID()}`},
               ${`rev-${crypto.randomUUID()}`}, 'purchase',
               ${options.purchaseStatus ?? 'succeeded'}::transaction_status_t, p.amount_usd_cents,
               'store', 'sandbox'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = 'black_badge' AND p.provider = 'app_store'
         ORDER BY p.version DESC LIMIT 1
        RETURNING id::text AS id`);
        purchaseId = paid!.id;
        if (verified) {
          await admin.db.execute(sql`
          INSERT INTO badge_applications (user_id, status, steps_done, current_step,
                                          payment_transaction_id, submitted_at, decided_at)
          VALUES (${id}::uuid, 'approved', ARRAY['phone','consent','face_check','pay']::badge_step_t[],
                  'pay', ${purchaseId}::uuid, now() - interval '30 days', now() - interval '29 days')`);
        }
      }
      return { id, purchaseId };
    };

    test('rule 23: a forced re-verification opens a new application at face_check on the original purchase; the member stays verified; after the face check the submit charges nothing; the approval completes the request', async () => {
      const { id, purchaseId } = await member();
      const opened = await store.requestReverification(actor(), id, {
        reasonCode: 'face_mismatch',
        note: 'synthetic',
      });

      const [request] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT status, reason_code, requested_by::text AS requested_by, due_at,
             badge_application_id::text AS application_id, case_id::text AS case_id
        FROM reverification_requests WHERE id = ${opened.request_id}::uuid`);
      expect(request).toEqual({
        status: 'open',
        reason_code: 'face_mismatch',
        requested_by: staffId,
        due_at: null, // no deadline yet (GAP-MOD06-31)
        application_id: opened.application_id,
        case_id: opened.case_id,
      });
      const [kase] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT kind::text AS kind, status::text AS status, source_table, source_id::text AS source_id
        FROM moderation_cases WHERE id = ${opened.case_id}::uuid`);
      expect(kase).toEqual({
        kind: 'face_mismatch_review',
        status: 'queued',
        source_table: 'reverification_requests',
        source_id: opened.request_id,
      });
      const [application] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT status::text AS status, current_step::text AS current_step,
             steps_done::text[] AS steps_done, payment_transaction_id::text AS payment
        FROM badge_applications WHERE id = ${opened.application_id}::uuid`);
      expect(application).toEqual({
        status: 'draft',
        current_step: 'face_check',
        steps_done: ['phone', 'consent', 'vibe'],
        payment: purchaseId,
      });
      const [audited] = await admin.db.execute<{ actions: string[] }>(sql`
      SELECT array_agg(action ORDER BY id)::text[] AS actions FROM admin_audit_log
       WHERE target_id::text = ${opened.request_id}`);
      // The request's whole audit set (the audit contract, MOD-01 API gate item 3).
      expect(audited!.actions).toEqual(['member.reverify.request']);
      // Verified until the decision (coordinator, 24 Dec 2026).
      const userOf = async () =>
        (
          await admin.db.execute<{ verified: boolean; role: string }>(sql`
          SELECT is_verified AS verified, role::text AS role FROM users WHERE id = ${id}::uuid`)
        )[0];
      expect(await userOf()).toEqual({ verified: true, role: 'ACTIVE' });

      // The member resumes at the face check, then submits: the original purchase, nothing new.
      const view = await withMemberTx(database, id, (tx) => readApplicationView(tx, id));
      expect(view).toMatchObject({ id: opened.application_id, current_step: 'face_check' });
      await withMemberTx(database, id, (tx) => markStepDone(tx, id, 'face_check'));
      const submitted = await postgresSubmissionStore(database, readerBadgePayment()).submit(id);
      expect(submitted.application).toMatchObject({ status: 'submitted' });
      const [paid] = await admin.db.execute<{ payment: string; purchases: number }>(sql`
      SELECT b.payment_transaction_id::text AS payment,
             (SELECT count(*)::int FROM transactions WHERE user_id = ${id}::uuid) AS purchases
        FROM badge_applications b WHERE b.id = ${opened.application_id}::uuid`);
      expect(paid).toEqual({ payment: purchaseId!, purchases: 1 });

      // The reviewer approves: the request completes and its case closes.
      await admin.db.execute(sql`
      UPDATE moderation_cases SET status = 'claimed', claimed_by = ${staffId}::uuid, claimed_at = now()
       WHERE source_table = 'badge_applications' AND source_id = ${opened.application_id}::uuid`);
      const decided = await withAdminTx(admin, (tx) =>
        approveBadgeApplication(tx, {
          applicationId: opened.application_id,
          decidedBy: { kind: 'admin', adminId: staffId },
          decisionNote: 'the same person',
        }),
      );
      expect(decided).toMatchObject({ ok: true });
      const [done] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT r.status, r.completed_at IS NOT NULL AS completed, c.status::text AS case_status
        FROM reverification_requests r JOIN moderation_cases c ON c.id = r.case_id
       WHERE r.id = ${opened.request_id}::uuid`);
      expect(done).toEqual({ status: 'completed', completed: true, case_status: 'closed' });
      expect((await userOf())?.verified).toBe(true);
    });

    test('rule 23: a forced re-verification not approved withdraws verification as PM4 rule 21 does: the badge and verified drop, the role falls, billing and the purchase untouched, no refund; the request completes and its case closes', async () => {
      const { id, purchaseId } = await member();
      // The badge grant from the first approval, through the entitlement service as approval writes it.
      await admin.db.execute(sql`
        SELECT grant_entitlement(${id}::uuid, 'badge', b.id, NULL, NULL, NULL, 'badge_approved',
                                 'admin', ${staffId}::uuid)
          FROM badge_applications b WHERE b.user_id = ${id}::uuid AND b.status = 'approved'`);
      const opened = await store.requestReverification(actor(), id, {
        reasonCode: 'face_mismatch',
      });
      await withMemberTx(database, id, (tx) => markStepDone(tx, id, 'face_check'));
      await postgresSubmissionStore(database, readerBadgePayment()).submit(id);
      await admin.db.execute(sql`
        UPDATE moderation_cases SET status = 'claimed', claimed_by = ${staffId}::uuid, claimed_at = now()
         WHERE source_table = 'badge_applications' AND source_id = ${opened.application_id}::uuid`);
      const outcome = await postgresBadgeReviewStore(admin).decide(
        { context: actor(), adminId: staffId, scopes: [{ kind: 'global', value: null }] },
        opened.application_id,
        {
          decision: 'not_approved',
          reason_code: 'identity',
          member_message_key: 'badge.not_approved.identity',
          reason: 'the face does not match',
        },
        60,
      );
      expect(outcome.withdrawnMemberId).toBe(id);
      const [state] = await admin.db.execute<Record<string, unknown>>(sql`
        SELECT u.is_verified AS verified, u.role::text AS role,
               (SELECT count(*)::int FROM entitlement_grants g
                 WHERE g.user_id = u.id AND g.source = 'badge' AND g.revoked_at IS NULL) AS live_badge,
               (SELECT r.status FROM reverification_requests r WHERE r.id = ${opened.request_id}::uuid) AS request,
               (SELECT c.status::text FROM moderation_cases c JOIN reverification_requests r ON r.case_id = c.id
                 WHERE r.id = ${opened.request_id}::uuid) AS request_case,
               (SELECT b.status::text FROM badge_applications b WHERE b.id = ${opened.application_id}::uuid) AS application,
               (SELECT t.status::text FROM transactions t WHERE t.id = ${purchaseId}::uuid) AS purchase,
               (SELECT count(*)::int FROM refunds f JOIN transactions t ON t.id = f.transaction_id
                 WHERE t.user_id = u.id) AS refunds
          FROM users u WHERE u.id = ${id}::uuid`);
      expect(state).toEqual({
        verified: false,
        role: 'BASIC',
        live_badge: 0,
        request: 'completed',
        request_case: 'closed',
        application: 'not_approved',
        purchase: 'succeeded',
        refunds: 0,
      });
      const [audited] = await admin.db.execute<{ after: Record<string, unknown> }>(sql`
        SELECT after FROM admin_audit_log
         WHERE action = 'badge.not_approve' AND target_id::text = ${opened.application_id}`);
      expect(audited?.after).toMatchObject({
        reverification_request_id: opened.request_id,
        reverification: 'withdrawn',
      });
    });

    test('rule 23: refusals write nothing: a request already open, a member never verified, no purchase to carry, only a refunded one, an application already open', async () => {
      const counts = async (id: string) =>
        (
          await admin.db.execute<{ requests: number; applications: number }>(sql`
          SELECT (SELECT count(*)::int FROM reverification_requests WHERE user_id = ${id}::uuid) AS requests,
                 (SELECT count(*)::int FROM badge_applications WHERE user_id = ${id}::uuid) AS applications`)
        )[0];
      const twice = await member();
      await store.requestReverification(actor(), twice.id, { reasonCode: 'face_mismatch' });
      expect(
        await refusal(
          store.requestReverification(actor(), twice.id, { reasonCode: 'face_mismatch' }),
        ),
      ).toBe('duplicate');
      expect(await counts(twice.id)).toEqual({ requests: 1, applications: 2 });

      const never = await member({ verified: false });
      expect(
        await refusal(
          store.requestReverification(actor(), never.id, { reasonCode: 'face_mismatch' }),
        ),
      ).toBe('illegal_state');
      expect(await counts(never.id)).toEqual({ requests: 0, applications: 0 });

      const unpaid = await member({ purchase: false });
      expect(
        await refusal(
          store.requestReverification(actor(), unpaid.id, { reasonCode: 'face_mismatch' }),
        ),
      ).toBe('illegal_state');
      expect(await counts(unpaid.id)).toEqual({ requests: 0, applications: 0 });

      // Only a refunded purchase: nothing succeeded to carry over.
      const refunded = await member({ purchaseStatus: 'refunded' });
      expect(
        await refusal(
          store.requestReverification(actor(), refunded.id, { reasonCode: 'face_mismatch' }),
        ),
      ).toBe('illegal_state');
      expect(await counts(refunded.id)).toEqual({ requests: 0, applications: 1 });

      // A Black Badge application already open (a draft): refused, nothing added.
      const drafting = await member();
      await admin.db.execute(sql`
        INSERT INTO badge_applications (user_id, status, current_step)
        VALUES (${drafting.id}::uuid, 'draft', 'phone')`);
      expect(
        await refusal(
          store.requestReverification(actor(), drafting.id, { reasonCode: 'face_mismatch' }),
        ),
      ).toBe('illegal_state');
      expect(await counts(drafting.id)).toEqual({ requests: 0, applications: 2 });
    });
  },
);
