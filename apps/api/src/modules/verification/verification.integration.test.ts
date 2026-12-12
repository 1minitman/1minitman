import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { ensureDraft, postgresVerificationStore, WITHDRAW_REASON, WITHDRAW_SCREEN } from './index';

// MOD-06-API-06 on PostgreSQL (P-0416; rule 21; TRX-225): PM4's read and the biometric consent
// withdrawal, through the member connection (RLS and the users CHECK apply). Every row is this
// run's own and removed after; consent_records is append-only, so its rows go in replica mode.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const PAID = ['ACTIVE', 'CLASSIC', 'SUPER'];

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'PM4 and biometric consent withdrawal on PostgreSQL (MOD-06-API-06)',
  () => {
    let database: Database;
    let admin: Database;
    let n = 0;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    });
    afterAll(async () => {
      const mine = `verif.${run}.%`;
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records
                   WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${mine})`;
      });
      await owner.end();
      await admin.db.execute(
        sql`DELETE FROM badge_applications WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${mine})`,
      );
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${mine}`),
        adminUrl,
      );
      await database.close();
      await admin.close();
    });

    interface Setup {
      verified?: boolean;
      plan?: 'premium' | 'gold' | null;
      template?: boolean;
      consent?: boolean;
      phone?: boolean;
    }
    /** A member as the badge flow leaves them; the role is computed as the entitlement service would. */
    const member = async ({
      verified = true,
      plan = null,
      template = true,
      consent = true,
      phone = true,
    }: Setup = {}) => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, last_name, status, onboarding_step, is_verified, verified_at)
        VALUES (${`verif.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, ${verified},
                ${verified ? sql`now() - interval '3 days'` : null})
        RETURNING id::text AS id`);
      const id = row!.id;
      if (verified) {
        await admin.db.execute(sql`
          INSERT INTO entitlement_grants (user_id, source, grants_verified)
          VALUES (${id}::uuid, 'badge', true)`);
      }
      if (plan) {
        await admin.db.execute(sql`
          INSERT INTO entitlement_grants (user_id, source, plan_code)
          VALUES (${id}::uuid, 'subscription', ${plan})`);
      }
      await admin.db.execute(sql`SELECT refresh_member_role(${id}::uuid, 'test setup')`);
      if (consent) {
        await admin.db.execute(sql`
          INSERT INTO consent_records (user_id, kind, action, version, screen_code)
          VALUES (${id}::uuid, 'biometric', 'granted', 'v1', 'B2')`);
      }
      if (template) {
        await admin.db.execute(sql`
          INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc)
          VALUES (${id}::uuid, 'test', '\\x00'::bytea)`);
        await admin.db.execute(sql`
          INSERT INTO verification_records (user_id, kind, vendor, result)
          VALUES (${id}::uuid, 'liveness', 'test', 'pass')`);
      }
      if (phone) {
        const digits = String(10_000_000 + ((parseInt(run, 16) + n) % 89_999_999));
        await admin.db.execute(sql`
          INSERT INTO phone_numbers (user_id, e164, country, verified_at)
          VALUES (${id}::uuid, ${`+23480${digits}`}, 'NG', now() - interval '4 days')`);
      }
      return id;
    };
    const userOf = async (id: string) => {
      const [row] = await admin.db.execute<{
        role: string;
        plan: string;
        is_verified: boolean;
        verified_at: string | null;
      }>(sql`SELECT role::text AS role, plan::text AS plan, is_verified, verified_at::text AS verified_at
                FROM users WHERE id = ${id}::uuid`);
      return row!;
    };
    const store = () => postgresVerificationStore(database);

    test('PM4 shows the masked phone, the face check, the template held and verified since', async () => {
      const id = await member();
      const view = await store().mine(id);
      expect(view.phone?.masked).toMatch(/^\+234\*\*\*\d{2}$/);
      expect(view.phone?.verified_at).toMatch(/Z$/);
      expect(view.face_check).toEqual({ result: 'pass', checked_at: expect.any(String) });
      expect(view.template_held.held).toBe(true);
      expect(view.template_held.since).toMatch(/Z$/);
      expect(view.verified_since).toMatch(/Z$/);
      // A member with nothing held.
      const bare = await member({ verified: false, template: false, consent: false, phone: false });
      expect(await store().mine(bare)).toEqual({
        phone: null,
        face_check: null,
        template_held: { held: false, since: null },
        verified_since: null,
      });
    });

    test('rule 21: withdrawal records the consent, marks the template, drops the badge and verified, and leaves billing', async () => {
      const id = await member({ plan: 'premium' });
      expect(await userOf(id)).toMatchObject({
        role: 'CLASSIC',
        plan: 'premium',
        is_verified: true,
      });
      await store().withdrawFace(id);

      const consents = await admin.db.execute<{ action: string; screen_code: string }>(sql`
        SELECT action::text AS action, screen_code FROM consent_records
         WHERE user_id = ${id}::uuid AND kind = 'biometric' ORDER BY created_at, id`);
      expect(consents.map((c) => [c.action, c.screen_code])).toEqual([
        ['granted', 'B2'],
        ['withdrawn', WITHDRAW_SCREEN],
      ]);
      const [template] = await admin.db.execute<{ deleted: boolean; vendor_deleted: boolean }>(sql`
        SELECT deleted_at IS NOT NULL AS deleted, vendor_deleted_at IS NOT NULL AS vendor_deleted
          FROM face_templates WHERE user_id = ${id}::uuid`);
      // Marked for the worker's face_template.delete job, not yet gone at the vendor.
      expect(template).toEqual({ deleted: true, vendor_deleted: false });
      const grants = await admin.db.execute<{ source: string; revoked: boolean }>(sql`
        SELECT source::text AS source, revoked_at IS NOT NULL AS revoked FROM entitlement_grants
         WHERE user_id = ${id}::uuid ORDER BY source`);
      // The subscription stays: withdrawal does not cancel billing.
      expect(grants.map((g) => [g.source, g.revoked])).toEqual([
        ['badge', true],
        ['subscription', false],
      ]);
      expect(await userOf(id)).toEqual({
        role: 'BASIC',
        plan: 'free',
        is_verified: false,
        verified_at: null,
      });
      const history = await admin.db.execute<{
        to_role: string;
        to_plan: string;
        actor: string;
      }>(sql`
        SELECT to_role::text AS to_role, to_plan::text AS to_plan, actor_kind::text AS actor
          FROM role_history WHERE user_id = ${id}::uuid AND reason = ${WITHDRAW_REASON}
         ORDER BY id`);
      expect(history.map((h) => [h.to_role, h.to_plan, h.actor])).toEqual([
        ['BASIC', 'premium', 'member'],
        ['BASIC', 'free', 'member'],
      ]);
      expect((await store().mine(id)).template_held).toEqual({ held: false, since: null });
    });

    test('withdrawal never leaves a paid role on an unverified member, whatever the plan', async () => {
      for (const plan of [null, 'premium', 'gold'] as const) {
        const id = await member({ plan });
        expect(PAID).toContain((await userOf(id)).role);
        await store().withdrawFace(id);
        const after = await userOf(id);
        expect(after.is_verified).toBe(false);
        expect(PAID).not.toContain(after.role);
        expect(after.plan).toBe('free');
      }
      // Why the order matters: the users CHECK refuses an unverified member who keeps a paid role.
      const id = await member();
      let refused: unknown;
      try {
        await admin.db.execute(sql`UPDATE users SET is_verified = false WHERE id = ${id}::uuid`);
      } catch (error) {
        refused = error;
      }
      expect(String((refused as { cause?: unknown })?.cause ?? refused)).toContain('check');
    });

    test('a repeat withdrawal is a no-op that still succeeds', async () => {
      const id = await member();
      await store().withdrawFace(id);
      const count = async () => {
        const [row] = await admin.db.execute<{ consents: number; history: number }>(sql`
          SELECT (SELECT count(*)::int FROM consent_records WHERE user_id = ${id}::uuid) AS consents,
                 (SELECT count(*)::int FROM role_history WHERE user_id = ${id}::uuid) AS history`);
        return row!;
      };
      const before = await count();
      await store().withdrawFace(id);
      expect(await count()).toEqual(before);
    });

    test('a member who never held face data gets 409 illegal_state, and nothing is written', async () => {
      const id = await member({ verified: false, template: false, consent: false });
      let error: unknown;
      try {
        await store().withdrawFace(id);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('illegal_state');
      const [row] = await admin.db.execute<{ consents: number }>(sql`
        SELECT count(*)::int AS consents FROM consent_records WHERE user_id = ${id}::uuid`);
      expect(row!.consents).toBe(0);
    });

    test('consent given but no template yet (mid-flow): withdrawal records it and leaves the open application', async () => {
      const id = await member({ verified: false, template: false });
      const draft = await withMemberTx(database, id, (tx) =>
        ensureDraft(tx, id, { trigger_surface: 'like' }),
      );
      await store().withdrawFace(id);
      const [consent] = await admin.db.execute<{ action: string }>(sql`
        SELECT action::text AS action FROM consent_records
         WHERE user_id = ${id}::uuid ORDER BY created_at DESC, id DESC LIMIT 1`);
      expect(consent!.action).toBe('withdrawn');
      // DEC-021 (c), GAP-MOD06-05: the application is untouched until the owner rules.
      const [application] = await admin.db.execute<{ status: string }>(sql`
        SELECT status::text AS status FROM badge_applications WHERE id = ${draft!.id}::uuid`);
      expect(application!.status).toBe('draft');
    });
  },
);
