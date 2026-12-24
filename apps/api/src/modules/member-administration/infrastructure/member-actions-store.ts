import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx } from '../../admin-access';
import type { SessionTokens } from '../../member-identity';
import {
  changedFields,
  DEFAULT_BULK_ACTION_MAX,
  DEFAULT_NICKNAME_HOLD_DAYS,
  nicknameFromFirstName,
} from '../domain/member-actions';
import { positiveInt } from '../domain/standing';
import type { MemberActionStore, RectifyChange } from '../application/member-actions-ports';

// PostgreSQL side of the non-sanction member actions (MOD-05-API-04). Each action is one admin
// transaction (the admin role bypasses row-level security) holding the change and its audit row
// (rule 7); the member's row is locked first, and an erased member is `not_found`.

const configInt = async (tx: Tx | Database['db'], key: string, fallback: number) => {
  const [row] = await tx.execute<{ value: unknown }>(
    sql`SELECT value FROM remote_config WHERE key = ${key}`,
  );
  return positiveInt(row?.value, fallback);
};

interface UserRow extends Record<string, unknown> {
  first_name: string;
  last_name: string | null;
  locale: 'en' | 'pcm' | 'fr';
  country: string | null;
}

const lockMember = async (
  tx: Tx,
  memberId: string,
  options: { allowBanned?: boolean } = {},
): Promise<UserRow> => {
  const [row] = await tx.execute<UserRow & { status: string }>(sql`
    SELECT first_name, last_name, locale::text AS locale, country::text AS country,
           status::text AS status
      FROM users WHERE id = ${memberId}::uuid AND status <> 'deleted' FOR UPDATE`);
  if (!row) throw new ProblemError('not_found');
  // Rule 18: a banned record allows only an unban and data requests (signing out stays allowed).
  if (row.status === 'banned' && !options.allowBanned) {
    throw new ProblemError('illegal_state', {
      detail: 'This account is banned; only an unban or a data request applies.',
    });
  }
  const { status: _status, ...user } = row;
  return user;
};

const lockProfile = async (tx: Tx, memberId: string) => {
  const [row] = await tx.execute<Record<string, unknown>>(sql`
    SELECT nickname, nickname_changed_at, created_at, bio, status_note, job_title, employer,
           is_hidden, hidden_reason
      FROM profiles WHERE user_id = ${memberId}::uuid FOR UPDATE`);
  // A member still in sign-up has no profile yet: nothing to reset, clear or hide.
  if (!row) throw new ProblemError('illegal_state', { detail: 'The member has no profile yet.' });
  return row;
};

const isCheckViolation = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { code?: string }).code === '23514' ||
    (error as { cause?: { code?: string } }).cause?.code === '23514');

export interface MemberActionStoreDeps {
  database: Database;
  /** member-identity's session revocation (the same rows a member's own sign-out changes). */
  sessions: Pick<SessionTokens, 'revoke'>;
}

export const postgresMemberActionStore = ({
  database,
  sessions,
}: MemberActionStoreDeps): MemberActionStore => ({
  rectify: (actor, memberId, change) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      const before = await lockMember(tx, memberId);
      const changed = changedFields(before, change as Partial<UserRow>);
      const set = (key: keyof RectifyChange) => change[key] as string | null;
      if (changed.length > 0) {
        await tx.execute(sql`
          UPDATE users SET ${sql.join(
            changed.map((key) =>
              key === 'country'
                ? sql`country = ${set('country')}::iso_country`
                : key === 'locale'
                  ? sql`locale = ${set('locale')}::app_locale`
                  : sql`${sql.identifier(key)} = ${set(key as keyof RectifyChange)}`,
            ),
            sql`, `,
          )}, updated_at = now()
           WHERE id = ${memberId}::uuid`);
      }
      const pick = (row: Record<string, unknown>) =>
        Object.fromEntries(changed.map((key) => [key, row[key] ?? null]));
      await audit({
        action: 'member.update',
        targetType: 'user',
        targetId: memberId,
        before: pick(before),
        after: pick({ ...before, ...change }),
        // Names are personal and stay masked; locale and country are not.
        plain: ['locale', 'country'],
      });
      return changed;
    }),

  resetNickname: (actor, memberId) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      const user = await lockMember(tx, memberId);
      const profile = await lockProfile(tx, memberId);
      const nickname = nicknameFromFirstName(user.first_name);
      if (!nickname) {
        throw new ProblemError('illegal_state', {
          detail: 'The first name is too short to be a nickname.',
        });
      }
      const old = profile.nickname as string;
      const holdDays = await configInt(tx, 'nickname.hold_days', DEFAULT_NICKNAME_HOLD_DAYS);
      if (nickname !== old) {
        await tx.execute(sql`
          INSERT INTO nickname_history (user_id, nickname, used_from, held_until)
          VALUES (${memberId}::uuid, ${old},
                  ${(profile.nickname_changed_at ?? profile.created_at) as string}::timestamptz,
                  now() + make_interval(days => ${holdDays}::int))`);
      }
      try {
        await tx.execute(sql`
          UPDATE profiles SET nickname = ${nickname}, nickname_is_default = true,
                 nickname_changed_at = now(), version = version + 1, updated_at = now()
           WHERE user_id = ${memberId}::uuid`);
      } catch (error) {
        // The first name breaks a nickname rule (digits or a link): refuse rather than guess.
        if (isCheckViolation(error)) {
          throw new ProblemError('illegal_state', {
            detail: 'The first name cannot be used as a nickname.',
          });
        }
        throw error;
      }
      await audit({
        action: 'member.nickname.reset',
        targetType: 'profile',
        targetId: memberId,
        before: { nickname: old },
        after: { nickname },
      });
      return nickname === old ? [] : ['nickname'];
    }),

  clearContent: (actor, memberId, fields, reasonCode) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      await lockMember(tx, memberId);
      const [reason] = await tx.execute<{ code: string }>(sql`
        SELECT code FROM decision_reasons
         WHERE domain = 'sanction' AND code = ${reasonCode} AND is_active`);
      if (!reason) {
        throw new ProblemError('validation', {
          errors: [
            { path: 'reason_code', code: 'not_allowed', message: 'Not an active sanction reason.' },
          ],
        });
      }
      const profile = await lockProfile(tx, memberId);
      const changed = fields.filter((field) => profile[field] !== null);
      if (changed.length > 0) {
        await tx.execute(sql`
          UPDATE profiles SET ${sql.join(
            changed.map((field) => sql`${sql.identifier(field)} = NULL`),
            sql`, `,
          )}${changed.includes('status_note') ? sql`, status_note_expires_at = NULL` : sql``},
                 version = version + 1, updated_at = now()
           WHERE user_id = ${memberId}::uuid`);
      }
      await tx.execute(sql`
        INSERT INTO moderation_actions
          (actor_kind, admin_id, target_user_id, target_type, target_id, action, reason_code, note)
        VALUES ('admin', ${actor.adminId}::uuid, ${memberId}::uuid, 'profile', ${memberId}::uuid,
                'remove_content', ${reasonCode}, ${`cleared: ${fields.join(', ')}`})`);
      await audit({
        action: 'member.content.clear',
        targetType: 'profile',
        targetId: memberId,
        before: Object.fromEntries(changed.map((field) => [field, profile[field]])),
        after: Object.fromEntries(changed.map((field) => [field, null])),
      });
      return changed;
    }),

  hideProfile: (actor, memberId) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      await lockMember(tx, memberId);
      const profile = await lockProfile(tx, memberId);
      // Already hidden (by this or a stronger reason, e.g. a suspension): left as it is.
      const changed = profile.is_hidden === true ? [] : ['is_hidden', 'hidden_reason'];
      if (changed.length > 0) {
        await tx.execute(sql`
          UPDATE profiles SET is_hidden = true, hidden_reason = 'restricted', updated_at = now()
           WHERE user_id = ${memberId}::uuid`);
      }
      await audit({
        action: 'member.profile.hide',
        targetType: 'profile',
        targetId: memberId,
        before: { is_hidden: profile.is_hidden, hidden_reason: profile.hidden_reason },
        after:
          changed.length > 0
            ? { is_hidden: true, hidden_reason: 'restricted' }
            : { is_hidden: profile.is_hidden, hidden_reason: profile.hidden_reason },
        plain: ['is_hidden', 'hidden_reason'],
      });
      return changed;
    }),

  revokeSessions: (actor, memberId) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      await lockMember(tx, memberId, { allowBanned: true });
      const ids = await sessions.revoke(tx, { memberId, reason: 'admin' });
      await audit({
        action: 'member.sessions.revoke',
        targetType: 'user',
        targetId: memberId,
        before: { live_sessions: ids.length },
        after: { live_sessions: 0 },
        plain: ['live_sessions'],
      });
      return ids;
    }),

  grant: (actor, memberId, plan, endsAt) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      await lockMember(tx, memberId);
      // MOD-10 rule 4 (0115): grant_entitlement() is the only writer of entitlement_grants; it also
      // refreshes the cached role (rule 17), so v_role_drift has no row for the member.
      const [grant] = await tx.execute<{ id: string }>(sql`
        SELECT grant_entitlement(${memberId}::uuid, 'admin_comp', NULL, ${plan}::plan_t, NULL,
                                 ${endsAt}::timestamptz, 'admin_comp', 'admin',
                                 ${actor.adminId}::uuid)::text AS id`);
      const [refreshed] = await tx.execute<{ role: string }>(sql`
        SELECT role::text AS role FROM users WHERE id = ${memberId}::uuid`);
      await audit({
        action: 'member.entitlement.grant',
        targetType: 'entitlement_grant',
        targetId: grant!.id,
        before: null,
        after: { member_id: memberId, plan, ends_at: endsAt, role: refreshed!.role },
        plain: ['member_id', 'plan', 'ends_at', 'role'],
      });
      return { grant_id: grant!.id, role: refreshed!.role };
    }),

  credit: (actor, memberId, days, reason) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      await lockMember(tx, memberId);
      const [credit] = await tx.execute<{ id: string }>(sql`
        INSERT INTO billing_credits (user_id, days, reason)
        VALUES (${memberId}::uuid, ${days}, ${reason})
        RETURNING id::text AS id`);
      await audit({
        action: 'member.credit.create',
        targetType: 'billing_credit',
        targetId: credit!.id,
        before: null,
        after: { member_id: memberId, days, reason },
        plain: ['member_id', 'days', 'reason'],
      });
      return { credit_id: credit!.id };
    }),

  bulkMax: () => configInt(database.db, 'admin.bulk_action_max', DEFAULT_BULK_ACTION_MAX),

  // MOD-06 rule 23 (P-0967, TRX-742; TRX-003): the request, its `face_mismatch_review` case and
  // the new application, in one transaction at request time (coordinator, 24 Dec 2026). The
  // application starts at `face_check` with the steps already proven carried over, on the
  // member's original Black Badge purchase, so there is no charge; the member stays verified
  // until the decision. No `due_at` yet (GAP-MOD06-31) and no notice (GAP-MOD06-32).
  requestReverification: (actor, memberId, input) =>
    withAuditedAdminTx(database, actor, async (tx, audit) => {
      const user = await lockMember(tx, memberId);
      const [state] = await tx.execute<{ verified: boolean }>(sql`
        SELECT is_verified AS verified FROM users WHERE id = ${memberId}::uuid`);
      if (!state?.verified) {
        throw new ProblemError('illegal_state', {
          detail: 'The member has never been verified, so there is nothing to verify again.',
        });
      }
      const [open] = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM reverification_requests
         WHERE user_id = ${memberId}::uuid AND status = 'open'`);
      if (open) {
        throw new ProblemError('duplicate', { detail: 'A re-verification is already open.' });
      }
      const [application] = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM badge_applications
         WHERE user_id = ${memberId}::uuid
           AND status IN ('draft', 'submitted', 'in_review', 'needs_fix')`);
      if (application) {
        throw new ProblemError('illegal_state', {
          detail: 'The member already has a Black Badge application open.',
        });
      }
      // TRX-003: the new application carries the original succeeded purchase (no new charge).
      // Of the recorded steps (verification's RECORDED_STEPS) it carries phone, consent and vibe;
      // the face check is redone, and pay is recorded at submit.
      const [purchase] = await tx.execute<{ id: string }>(sql`
        SELECT t.id::text AS id FROM transactions t JOIN products p ON p.id = t.product_id
         WHERE t.user_id = ${memberId}::uuid AND p.code = 'black_badge'
           AND t.kind = 'purchase' AND t.status = 'succeeded'
         ORDER BY t.occurred_at, t.id LIMIT 1`);
      if (!purchase) {
        throw new ProblemError('illegal_state', {
          detail: 'The member has no Black Badge purchase to carry over.',
        });
      }
      const [created] = await tx.execute<{ id: string }>(sql`
        INSERT INTO badge_applications (user_id, status, steps_done, current_step,
                                        payment_transaction_id)
        VALUES (${memberId}::uuid, 'draft', ARRAY['phone', 'consent', 'vibe']::badge_step_t[],
                'face_check', ${purchase.id}::uuid)
        RETURNING id::text AS id`);
      const slaHours = await configInt(tx, 'badge.sla_hours', 24);
      const [ids] = await tx.execute<{ request_id: string }>(sql`
        SELECT uuid_v7()::text AS request_id`);
      const requestId = ids!.request_id;
      const [kase] = await tx.execute<{ id: string }>(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      sla_due_at)
        VALUES ('face_mismatch_review', ${memberId}::uuid, 'reverification_requests',
                ${requestId}::uuid, ${user.country}, now() + make_interval(hours => ${slaHours}))
        RETURNING id::text AS id`);
      await tx.execute(sql`
        INSERT INTO reverification_requests (id, user_id, requested_by, reason_code, note,
                                             case_id, badge_application_id)
        VALUES (${requestId}::uuid, ${memberId}::uuid, ${actor.adminId}::uuid,
                ${input.reasonCode}, ${input.note ?? null}, ${kase!.id}::uuid,
                ${created!.id}::uuid)`);
      await audit({
        action: 'member.reverify.request',
        targetType: 'reverification_request',
        targetId: requestId,
        before: null,
        after: {
          member_id: memberId,
          reason_code: input.reasonCode,
          case_id: kase!.id,
          application_id: created!.id,
          status: 'open',
        },
        plain: ['member_id', 'reason_code', 'case_id', 'application_id', 'status'],
      });
      return { request_id: requestId, case_id: kase!.id, application_id: created!.id };
    }),
});
