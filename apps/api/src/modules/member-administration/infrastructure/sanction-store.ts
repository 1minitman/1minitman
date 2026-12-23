import {
  enqueueNotification,
  settleAccountStatus,
  unhideProfile,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditFn } from '../../admin-access';
import type {
  MemberSessionRevoker,
  SanctionActor,
  SanctionOutcome,
  SanctionView,
} from '../application/sanction-ports';
import {
  isRefusal,
  restrictionEnd,
  suspensionEnd,
  type SanctionDurations,
} from '../domain/sanctions';
import type { AccountStatus, RestrictionKind } from '../domain/standing';

export { liveKinds, settleAccountStatus, unhideProfile } from '@1minitman/db';

// A11 restrict, suspend and lift in PostgreSQL (MOD-05-API-05, P-0401, TRX-214; rules 9–12, 15).
// One admin transaction per write: the sanction row, its `moderation_actions` row, the account
// status, the member's notice (outbox, so a rollback sends nothing) and one audit row.

const ALL_SCOPES = ['new_conversations', 'direct_specs', 'group_posts', 'discovery', 'spotlight'];

/** `moderation_action_t` of each write. */
const ACTIONS = {
  restricted: { create: 'restrict', lift: 'lift_restriction' },
  suspended: { create: 'suspend', lift: 'unsuspend' },
} as const;
/** The audit actions (plan §4.1). */
const AUDIT = {
  restricted: { create: 'member.restriction.create', lift: 'member.restriction.lift' },
  suspended: { create: 'member.suspension.create', lift: 'member.suspension.lift' },
} as const;
/** `billing_credits.reason` of a credit on lift. */
const CREDIT_REASON = { restricted: 'restriction_cleared', suspended: 'suspension_overturned' };

type SanctionKind = 'restricted' | 'suspended';

const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

type Row = {
  id: string;
  kind: RestrictionKind;
  scope: string[];
  reason_code: string;
  member_message_key: string | null;
  starts_at: string;
  ends_at: string | null;
  lifted_at: string | null;
  lifted_by: string | null;
  paid_days_credited: number;
  action_id: string | null;
};

const RETURNING = sql`id::text AS id, kind::text AS kind, scope, reason_code, member_message_key,
  ${iso('starts_at')} AS starts_at, ${iso('ends_at')} AS ends_at, ${iso('lifted_at')} AS lifted_at,
  lifted_by::text AS lifted_by, paid_days_credited, action_id::text AS action_id`;

const view = (row: Row, memberId: string, status: AccountStatus): SanctionView => ({
  id: row.id,
  member_id: memberId,
  kind: row.kind,
  scope: row.scope,
  reason_code: row.reason_code,
  member_message_key: row.member_message_key,
  starts_at: row.starts_at,
  ends_at: row.ends_at,
  lifted_at: row.lifted_at,
  lifted_by: row.lifted_by,
  paid_days_credited: row.paid_days_credited,
  account_status: status,
});

const invalid = (path: string, code: 'not_allowed' | 'invalid_format', message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

/**
 * The member, locked, or 404 when missing or erased. Scope (rule 2) is the service's check, through
 * MOD-05-API-04's `MemberScope`, before the write.
 */
const lockMember = async (tx: Tx, memberId: string) => {
  const [member] = await tx.execute<{ status: AccountStatus }>(sql`
    SELECT status::text AS status FROM users
     WHERE id = ${memberId}::uuid AND status <> 'deleted' FOR UPDATE`);
  if (!member) throw new ProblemError('not_found');
  return member;
};

/** The sanctions-ladder category of an under-18 finding (`decision_reasons.category`). */
export const MINOR_CATEGORY = 'minor';

/**
 * The sanctions a reason may be used for (rule 15; P-0695): a reason of the `minor` category is a
 * ban only; any other a restriction, a suspension or a ban. The console filters by this answer.
 */
export const allowedSanctionActions = (
  category: string | null,
): ('restrict' | 'suspend' | 'ban')[] =>
  category === MINOR_CATEGORY ? ['ban'] : ['restrict', 'suspend', 'ban'];

/**
 * Rule 15: an active `sanction` reason with a message for the member. A reason of the catalogue's
 * `minor` category (`minor`, `permanent_minor`) is an under-18 finding, which is only ever a ban
 * (P-0673, TRX-453): a restriction or a suspension refuses it.
 */
const sanctionReason = async (tx: Tx, code: string): Promise<string> => {
  const [reason] = await tx.execute<{
    member_message_key: string | null;
    category: string | null;
  }>(sql`
    SELECT member_message_key, category FROM decision_reasons
     WHERE domain = 'sanction' AND code = ${code} AND is_active`);
  if (!reason) throw invalid('reason_code', 'not_allowed', 'Unknown sanction reason');
  if (reason.category === MINOR_CATEGORY) {
    throw invalid(
      'reason_code',
      'not_allowed',
      'An under-18 finding is a ban, never a restriction or suspension',
    );
  }
  if (!reason.member_message_key) {
    throw invalid('reason_code', 'not_allowed', 'This reason has no message for the member');
  }
  return reason.member_message_key;
};

export interface SanctionStoreDeps {
  database: Database;
  revoker: MemberSessionRevoker;
}

/** What a restriction or a suspension is made from (A11's dialog, or a case decision). */
export interface SanctionInput {
  reasonCode: string;
  reason: string;
  scope?: string[];
  durationHours?: number;
  endsAt?: string;
  days?: number;
}

/**
 * MOD-09's case that decided it (P-0650, TRX-431): its `moderation_actions` row names the case and
 * the ladder's suggestion (rule 26). Absent for A11's own writes, which leave those columns NULL.
 */
export interface SanctionLink {
  caseId?: string;
  ladderSuggestion?: unknown;
  offLadderReason?: string;
  /**
   * MOD-10 rule 23 (P-0870): a restriction a moderator confirms on a chargeback review case is
   * sourced `chargeback`; every other A11 or case sanction is the moderator's.
   */
  restrictionSource?: 'chargeback';
}

/**
 * A restriction or a suspension, written in the caller's transaction (P-0650): the A11 routes run
 * it in their own audited transaction; a MOD-09 case decision runs it in the case's, so the case,
 * the sanction, the ledger and the audit commit together or not at all. What must wait for the
 * commit (sessions denied, the account signal, billing) is the caller's: see `SanctionOutcome`.
 */
export const createSanctionInTx = async (
  tx: Tx,
  audit: AuditFn,
  deps: { revoker: MemberSessionRevoker },
  kind: SanctionKind,
  actor: { adminId: string },
  memberId: string,
  input: SanctionInput,
  durations: SanctionDurations,
  link: SanctionLink = {},
): Promise<SanctionOutcome & { actionId: string }> => {
  const { revoker } = deps;
  const member = await lockMember(tx, memberId);
  if (member.status === 'banned') {
    // Rule 18: a banned record allows only an unban and data requests.
    throw new ProblemError('illegal_state', {
      detail: 'This account is banned; only an unban or a data request applies.',
    });
  }
  const messageKey = await sanctionReason(tx, input.reasonCode);
  const now = new Date();
  const end =
    kind === 'restricted'
      ? restrictionEnd({ durationHours: input.durationHours, endsAt: input.endsAt }, durations, now)
      : suspensionEnd({ days: input.days, reasonCode: input.reasonCode }, durations, now);
  if (isRefusal(end)) throw invalid(end.path, 'not_allowed', end.message);
  // A row past its end that the expiry job has not reached yet still holds the unique slot:
  // it is closed here as expired (no lifter), not refused.
  await tx.execute(sql`
        UPDATE account_restrictions SET lifted_at = now()
         WHERE user_id = ${memberId}::uuid AND kind = ${kind}::restriction_kind_t
           AND lifted_at IS NULL AND ends_at IS NOT NULL AND ends_at <= now()`);
  const [open] = await tx.execute<{ id: string }>(sql`
        SELECT id FROM account_restrictions
         WHERE user_id = ${memberId}::uuid AND kind = ${kind}::restriction_kind_t
           AND lifted_at IS NULL`);
  if (open) {
    throw new ProblemError('illegal_state', {
      detail: `The member already has a live ${kind === 'restricted' ? 'restriction' : 'suspension'}.`,
    });
  }
  const [action] = await tx.execute<{ id: string }>(sql`
        INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type, target_id,
                                        action, reason_code, note, expires_at, case_id,
                                        ladder_suggestion, off_ladder_reason)
        VALUES ('admin', ${actor.adminId}::uuid, ${memberId}::uuid, 'user', ${memberId}::uuid,
                ${ACTIONS[kind].create}::moderation_action_t, ${input.reasonCode}, ${input.reason},
                ${end ? end.toISOString() : null}::timestamptz, ${link.caseId ?? null}::uuid,
                ${link.ladderSuggestion === undefined ? null : JSON.stringify(link.ladderSuggestion)}::jsonb,
                ${link.offLadderReason ?? null})
        RETURNING id::text AS id`);
  const scope = kind === 'restricted' ? (input.scope ?? ALL_SCOPES) : ALL_SCOPES;
  const [row] = await tx.execute<Row>(sql`
        INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code,
                                          member_message_key, action_id, ends_at)
        VALUES (${memberId}::uuid, ${kind}::restriction_kind_t,
                ${`{${[...new Set(scope)].join(',')}}`}::text[],
                ${kind === 'restricted' ? (link.restrictionSource ?? 'moderator') : 'moderator'},
                ${input.reasonCode},
                ${messageKey}, ${action!.id}::uuid, ${end ? end.toISOString() : null}::timestamptz)
        RETURNING ${RETURNING}`);
  const status = await settleAccountStatus(tx, memberId, member.status);
  let revokedSessions: string[] = [];
  if (kind === 'suspended') {
    // Rule 11: signed out everywhere, and the profile hidden (a profile hidden for another
    // reason keeps it, so lifting the suspension never lifts that).
    revokedSessions = await revoker.revoke(tx, { memberId, reason: 'suspended' });
    await tx.execute(sql`
          UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended'
           WHERE user_id = ${memberId}::uuid AND NOT is_hidden`);
  }
  // The member's notice (plan §4.2): N21 restricted, N36 suspended. Literal codes, so the
  // enqueue-arguments check (TRX-176) can read each call.
  const created = {
    recipient: { kind: 'member' as const, userId: memberId },
    dedupeKey: `sanction:${row!.id}:created`,
  };
  if (kind === 'restricted') {
    await enqueueNotification(tx, { templateCode: 'N21', params: {}, ...created });
  } else {
    await enqueueNotification(tx, { templateCode: 'N36', params: {}, ...created });
  }
  await audit({
    action: AUDIT[kind].create,
    targetType: 'user',
    targetId: memberId,
    before: { status: member.status },
    after: {
      status,
      restriction_id: row!.id,
      reason_code: input.reasonCode,
      scope,
      ends_at: row!.ends_at,
    },
    plain: ['status', 'restriction_id', 'reason_code', 'scope', 'ends_at'],
  });
  return { sanction: view(row!, memberId, status), revokedSessions, actionId: action!.id };
};

/** The lift of a restriction or a suspension, in the caller's transaction (P-0650). */
export const liftSanctionInTx = async (
  tx: Tx,
  audit: AuditFn,
  kind: SanctionKind,
  actor: { adminId: string },
  memberId: string,
  restrictionId: string,
  input: { reason: string; creditDays: number },
  link: { caseId?: string } = {},
): Promise<SanctionOutcome & { actionId: string }> => {
  const member = await lockMember(tx, memberId);
  const [current] = await tx.execute<Row>(sql`
        SELECT ${RETURNING} FROM account_restrictions
         WHERE id = ${restrictionId}::uuid AND user_id = ${memberId}::uuid
           AND kind = ${kind}::restriction_kind_t
         FOR UPDATE`);
  if (!current) throw new ProblemError('not_found');
  if (current.lifted_at) {
    throw new ProblemError('illegal_state', { detail: 'This sanction was already lifted.' });
  }
  const [row] = await tx.execute<Row>(sql`
        UPDATE account_restrictions
           SET lifted_at = now(), lifted_by = ${actor.adminId}::uuid,
               paid_days_credited = ${input.creditDays}
         WHERE id = ${restrictionId}::uuid
        RETURNING ${RETURNING}`);
  const [liftAction] = await tx.execute<{ id: string }>(sql`
        INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type, target_id,
                                        action, reason_code, note, reverses_action_id, case_id)
        VALUES ('admin', ${actor.adminId}::uuid, ${memberId}::uuid, 'user', ${memberId}::uuid,
                ${ACTIONS[kind].lift}::moderation_action_t, ${current.reason_code}, ${input.reason},
                ${current.action_id}::uuid, ${link.caseId ?? null}::uuid)
        RETURNING id::text AS id`);
  if (input.creditDays > 0) {
    await tx.execute(sql`
          INSERT INTO billing_credits (user_id, days, reason, restriction_id)
          VALUES (${memberId}::uuid, ${input.creditDays}, ${CREDIT_REASON[kind]},
                  ${restrictionId}::uuid)`);
  }
  const status = await settleAccountStatus(tx, memberId, member.status);
  if (kind === 'suspended' && status !== 'suspended' && status !== 'banned') {
    await unhideProfile(tx, memberId, 'suspended');
  }
  // N35 "Restriction lifted" for either kind.
  await enqueueNotification(tx, {
    templateCode: 'N35',
    recipient: { kind: 'member', userId: memberId },
    params: {},
    dedupeKey: `sanction:${restrictionId}:lifted`,
  });
  await audit({
    action: AUDIT[kind].lift,
    targetType: 'user',
    targetId: memberId,
    before: { status: member.status },
    after: { status, restriction_id: restrictionId, credit_days: input.creditDays },
    plain: ['status', 'restriction_id', 'credit_days'],
  });
  return {
    sanction: view(row!, memberId, status),
    revokedSessions: [],
    actionId: liftAction!.id,
  };
};

export const postgresSanctionStore = ({ database, revoker }: SanctionStoreDeps) => {
  // A11's own writes: one audited admin transaction each, exactly as before P-0650.
  const create = (
    kind: SanctionKind,
    actor: SanctionActor,
    memberId: string,
    input: SanctionInput,
    durations: SanctionDurations,
  ): Promise<SanctionOutcome> =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { actionId: _, ...outcome } = await createSanctionInTx(
        tx,
        audit,
        { revoker },
        kind,
        actor,
        memberId,
        input,
        durations,
      );
      return outcome;
    });

  const lift = (
    kind: SanctionKind,
    actor: SanctionActor,
    memberId: string,
    restrictionId: string,
    input: { reason: string; creditDays: number },
  ): Promise<SanctionOutcome> =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { actionId: _, ...outcome } = await liftSanctionInTx(
        tx,
        audit,
        kind,
        actor,
        memberId,
        restrictionId,
        input,
      );
      return outcome;
    });

  /** When a suspension started, for the lost paid days the port counts (outside the write). */
  const startOf = async (memberId: string, restrictionId: string): Promise<Date | null> => {
    const [row] = await database.db.execute<{ starts_at: string }>(sql`
      SELECT ${iso('starts_at')} AS starts_at FROM account_restrictions
       WHERE id = ${restrictionId}::uuid AND user_id = ${memberId}::uuid`);
    return row ? new Date(row.starts_at) : null;
  };

  return { create, lift, startOf };
};

export type SanctionStore = ReturnType<typeof postgresSanctionStore>;
