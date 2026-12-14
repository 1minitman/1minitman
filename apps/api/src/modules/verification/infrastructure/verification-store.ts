import { maskPhone } from '@1minitman/contracts';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';

// PM4 (MOD-06-API-06, P-0416; plan §4.1, rule 21; TRX-225): what the member's verification holds,
// and withdrawing biometric consent. The template reference itself is never read here (TRX-199):
// only `face_templates`' non-secret columns. Deleting the template at the vendor is the worker's
// `face_template.delete` job, whose queue is the row this withdrawal marks.

export interface MyVerification {
  phone: { masked: string; verified_at: string | null } | null;
  face_check: { result: 'pass' | 'fail' | 'review'; checked_at: string } | null;
  template_held: { held: boolean; since: string | null };
  verified_since: string | null;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

/** The member event after a role change [TR §8.3]. */
export const ENTITLEMENTS_CHANGED_EVENT = 'entitlements.changed';

/** The `consent_records.screen_code` of PM4's withdrawal sheet. */
export const WITHDRAW_SCREEN = 'PM4';
/** The roles that need `is_verified` (the users CHECK). */
const PAID_ROLES = new Set(['ACTIVE', 'CLASSIC', 'SUPER']);
/** `role_history.reason` when withdrawal changes the role. */
export const WITHDRAW_REASON = 'biometric_consent_withdrawn';

export interface VerificationStore {
  mine(memberId: string): Promise<MyVerification>;
  /**
   * Rule 21: withdraws biometric consent, marks the template deleted (the worker deletes it at the
   * vendor), drops a paid role, revokes the badge grant, removes verified and recomputes the role,
   * in one transaction. Billing is untouched; an open application too (DEC-021 (c), GAP-MOD06-05).
   * Idempotent; 409 `illegal_state` only when there never was face data.
   */
  withdrawFace(memberId: string): Promise<void>;
}

export const postgresVerificationStore = (database: Database): VerificationStore => ({
  mine: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [phone] = await rows<{
        e164: string;
        dial_code: string | null;
        verified_at: Date | null;
      }>(
        tx,
        sql`SELECT p.e164, c.dial_code, p.verified_at FROM phone_numbers p
              LEFT JOIN countries c ON c.iso2 = p.country
             WHERE p.user_id = ${memberId}::uuid AND p.released_at IS NULL
             ORDER BY p.verified_at DESC NULLS LAST, p.created_at DESC LIMIT 1`,
      );
      const [check] = await rows<{ result: 'pass' | 'fail' | 'review'; created_at: Date }>(
        tx,
        sql`SELECT result::text AS result, created_at FROM verification_records
             WHERE user_id = ${memberId}::uuid AND kind IN ('liveness', 'face_match')
               AND result IN ('pass', 'fail', 'review')
             ORDER BY created_at DESC LIMIT 1`,
      );
      const [template] = await rows<{ created_at: Date; deleted_at: Date | null }>(
        tx,
        sql`SELECT created_at, deleted_at FROM face_templates WHERE user_id = ${memberId}::uuid`,
      );
      const [user] = await rows<{ verified_at: Date | null }>(
        tx,
        sql`SELECT verified_at FROM users WHERE id = ${memberId}::uuid`,
      );
      const held = template !== undefined && template.deleted_at === null;
      return {
        phone: phone
          ? { masked: maskPhone(phone.e164, phone.dial_code), verified_at: iso(phone.verified_at) }
          : null,
        face_check: check ? { result: check.result, checked_at: iso(check.created_at)! } : null,
        template_held: { held, since: held ? iso(template.created_at) : null },
        verified_since: iso(user?.verified_at ?? null),
      };
    }),

  withdrawFace: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [user] = await rows<{ is_verified: boolean; role: string; plan: string }>(
        tx,
        sql`SELECT is_verified, role::text AS role, plan::text AS plan FROM users
             WHERE id = ${memberId}::uuid FOR UPDATE`,
      );
      const [template] = await rows<{ live: boolean }>(
        tx,
        sql`SELECT deleted_at IS NULL AS live FROM face_templates
             WHERE user_id = ${memberId}::uuid FOR UPDATE`,
      );
      const [consent] = await rows<{ action: string; document_id: string | null; version: string }>(
        tx,
        sql`SELECT action::text AS action, document_id::text AS document_id, version
              FROM consent_records
             WHERE user_id = ${memberId}::uuid AND kind = 'biometric'
             ORDER BY created_at DESC, id DESC LIMIT 1`,
      );
      const granted = consent?.action === 'granted';
      // Naturally idempotent (the contract): a repeat after a withdrawal changes nothing and answers
      // 204. Only a member who never gave biometric consent nor held a template gets 409.
      if (!user?.is_verified && template === undefined && consent === undefined) {
        throw new ProblemError('illegal_state', { detail: 'There is no face data to withdraw.' });
      }
      if (granted) {
        await tx.execute(sql`
          INSERT INTO consent_records (user_id, kind, action, document_id, version, screen_code)
          VALUES (${memberId}::uuid, 'biometric', 'withdrawn', ${consent.document_id}::uuid,
                  ${consent.version}, ${WITHDRAW_SCREEN})`);
      }
      await tx.execute(sql`
        UPDATE face_templates SET deleted_at = now()
         WHERE user_id = ${memberId}::uuid AND deleted_at IS NULL`);
      // The order matters. A paid role needs `is_verified` (the users CHECK), and the role is
      // computed from `is_verified` (`compute_member_role`), so neither can go first. The role drops
      // to BASIC while still verified (allowed, and recorded), then verified goes, then
      // `refresh_member_role` settles the role and plan an unverified member has (BASIC or
      // PENDING_REVIEW, plan free), recording any further change.
      if (user && PAID_ROLES.has(user.role)) {
        await tx.execute(sql`
          UPDATE users SET role = 'BASIC', role_recomputed_at = now() WHERE id = ${memberId}::uuid`);
        await tx.execute(sql`
          INSERT INTO role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind)
          VALUES (${memberId}::uuid, ${user.role}::member_role_t, 'BASIC', ${user.plan}::plan_t,
                  ${user.plan}::plan_t, ${WITHDRAW_REASON}, 'member')`);
      }
      await tx.execute(sql`
        UPDATE entitlement_grants SET revoked_at = now()
         WHERE user_id = ${memberId}::uuid AND source = 'badge' AND revoked_at IS NULL`);
      await tx.execute(sql`
        UPDATE users SET is_verified = false, verified_at = NULL
         WHERE id = ${memberId}::uuid AND is_verified`);
      await tx.execute(
        sql`SELECT refresh_member_role(${memberId}::uuid, ${WITHDRAW_REASON}, 'member')`,
      );
    }),
});
