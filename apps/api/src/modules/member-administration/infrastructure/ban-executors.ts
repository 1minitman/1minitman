import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type {
  ApprovalAuditFn,
  ApprovalExecutor,
  ApprovalRegistry,
  ScopeTarget,
} from '../../admin-access';
import type { SessionTokens } from '../../member-identity';
import type { AccountSignal } from '../application/account-signal';
import type {
  ActionLogger,
  BillingPort,
  SessionDenyList,
} from '../application/member-actions-ports';
import type { AccountStatus } from '../domain/standing';
import { settleAccountStatus, unhideProfile } from './sanction-store';

// MOD-05-API-06 (P-0402, TRX-216): the approval executors of ban, unban and duplicate resolution
// (MOD-05 plan rules 13, 14, 16; [ADM §1.2]). The request is made by the route; a second admin's
// approval runs `execute` once, in the transaction that writes the verb's audit row.

const ALL_SCOPES = '{new_conversations,direct_specs,group_posts,discovery,spotlight}';

export interface BanExecutorDeps {
  sessions: Pick<SessionTokens, 'revoke'>;
  deny: SessionDenyList;
  signal: AccountSignal;
  billing: BillingPort;
  logger: ActionLogger;
  /** `APP_ENV`: the innocent duplicate outcome is refused in production (GAP-MOD05-13). */
  appEnv: string;
  /**
   * P-0681: MOD-09's side of a ban filed from a case or an unban filed from an appeal. Absent,
   * such a request cannot execute (`dependency_unavailable`); A11's own bans never need it.
   */
  caseLink?: CaseLinkPort;
}

/** A ban or an unban that a MOD-09 case or appeal is waiting for (P-0681, TRX-461). */
export interface CaseLinkPort {
  /** The approved ban ran: the case is decided with it, in the same transaction. */
  banExecuted(
    tx: Tx,
    input: {
      caseId: string;
      approvalId: string;
      actionId: string;
      reasonCode: string;
      requestedBy: string;
      audit: ApprovalAuditFn;
    },
  ): Promise<void>;
  /** The approved unban ran: the appeal is overturned with it, in the same transaction. */
  unbanExecuted(
    tx: Tx,
    input: {
      appealId: string;
      caseId: string;
      approvalId: string;
      actionId: string;
      requestedBy: string;
      decisionNote: string | null;
      memberMessageKey: string | null;
      audit: ApprovalAuditFn;
    },
  ): Promise<void>;
  /** The request was rejected or cancelled: the case or appeal stops waiting for it. */
  approvalClosed(
    tx: Tx,
    input: {
      caseId: string;
      appealId?: string;
      approvalId: string;
      status: 'rejected' | 'cancelled';
      audit: ApprovalAuditFn;
    },
  ): Promise<void>;
}

const linkMissing = () =>
  new ProblemError(
    'dependency_unavailable',
    {
      detail: 'This request belongs to a case or an appeal, which this server cannot finish.',
    },
    { expected: true },
  );

const UUID = /^[0-9a-f-]{36}$/i;
const uuidOr = (value: unknown): string | undefined | null =>
  value === undefined ? undefined : typeof value === 'string' && UUID.test(value) ? value : null;

/**
 * P-0681 (coordinator, 20 Dec 2026): one pending request of `action` per target, from A11 or from
 * a MOD-09 case or appeal. Checked after the request's own row is written (`afterRequest`), so it
 * is left out; `current` and `check` hold the target's row lock, so a concurrent request waits
 * for this one and then sees it.
 */
const refusePending = async (tx: Tx, action: string, targetId: string | null, self: string) => {
  if (!targetId) return;
  const [row] = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM admin_approvals
     WHERE action = ${action} AND target_id = ${targetId} AND id <> ${self}::uuid
       AND status = 'pending' AND expires_at > now()
     LIMIT 1`);
  if (row) {
    throw new ProblemError('duplicate', {
      detail:
        action === 'member.ban'
          ? 'A ban of this member is already waiting for approval.'
          : 'An unban of this ban is already waiting for approval.',
    });
  }
};

/** The refusal shape `check` returns (the registry's `ApprovalCheckRefusal`). */
type ApprovalCheckRefusal = NonNullable<
  Awaited<ReturnType<NonNullable<ApprovalExecutor['check']>>>
>;

const refuse = (code: ApprovalCheckRefusal['code'], detail: string): ApprovalCheckRefusal => ({
  code,
  details: { detail },
});
const fieldError = (path: string, message: string): ApprovalCheckRefusal => ({
  code: 'validation',
  details: { errors: [{ path, code: 'not_allowed', message }] },
});

/** The member row, locked; null when unknown or erased. */
const lockMember = async (tx: Tx, memberId: string) => {
  const [row] = await tx.execute<{ status: AccountStatus }>(sql`
    SELECT status::text AS status FROM users
     WHERE id = ${memberId}::uuid AND status <> 'deleted' FOR UPDATE`);
  return row ?? null;
};

const memberScope = async (tx: Tx, memberId: string): Promise<ScopeTarget> => {
  const [row] = await tx.execute<{ country: string | null; city: string | null }>(sql`
    SELECT u.country::text AS country, p.city_id::text AS city
      FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE u.id = ${memberId}::uuid`);
  return row ?? {};
};

/** Rule 15: an active `sanction` reason; its member-facing message key. */
const sanctionMessage = async (tx: Tx, code: string): Promise<string | null | undefined> => {
  const [row] = await tx.execute<{ key: string | null }>(sql`
    SELECT member_message_key AS key FROM decision_reasons
     WHERE domain = 'sanction' AND code = ${code} AND is_active`);
  return row ? row.key : undefined;
};

const afterCommit =
  (deps: BanExecutorDeps, work: () => Promise<void>, what: string) => async () => {
    try {
      await work();
    } catch (error) {
      deps.logger.warn(`${what}: after-commit step failed`, {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

/**
 * Rule 13, one function for a ban and a ban-evasion duplicate: the ban row (no end), the
 * moderation action, status `banned`, sessions revoked, the face template kept for ban checks,
 * the member's devices banned (a device another ban holds keeps that ban), the profile hidden
 * unless already hidden for another reason. Returns what must happen after commit.
 */
const banMember = async (
  tx: Tx,
  deps: BanExecutorDeps,
  input: {
    memberId: string;
    reasonCode: string;
    reason?: string;
    approvalId: string;
    requestedBy: string;
    /** P-0681: the case the ban was decided in, with its ladder (rule 26), as P-0650's rows. */
    caseLink?: { caseId: string; ladderSuggestion?: unknown; offLadderReason?: string };
  },
) => {
  const { memberId, reasonCode, approvalId, requestedBy, caseLink } = input;
  const messageKey = await sanctionMessage(tx, reasonCode);
  const [action] = await tx.execute<{ id: string }>(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code, note, approval_id,
                                    ladder_suggestion, off_ladder_reason)
    VALUES (${caseLink?.caseId ?? null}::uuid, 'admin', ${requestedBy}::uuid, ${memberId}::uuid,
            'user', ${memberId}::uuid, 'ban', ${reasonCode}, ${input.reason ?? null},
            ${approvalId}::uuid,
            ${caseLink?.ladderSuggestion === undefined ? null : JSON.stringify(caseLink.ladderSuggestion)}::jsonb,
            ${caseLink?.offLadderReason ?? null})
    RETURNING id::text AS id`);
  const [ban] = await tx.execute<{ id: string }>(sql`
    INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, member_message_key,
                                      action_id)
    VALUES (${memberId}::uuid, 'banned', ${ALL_SCOPES}::text[], 'moderator', ${reasonCode},
            ${messageKey ?? null}, ${action!.id}::uuid)
    RETURNING id::text AS id`);
  await tx.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${memberId}::uuid`);
  const revoked = await deps.sessions.revoke(tx, { memberId, reason: 'admin' });
  await tx.execute(
    sql`UPDATE face_templates SET retained_for_ban = true WHERE user_id = ${memberId}::uuid`,
  );
  // GAP-MOD16-62 (P-0797): a deletion already scheduled keeps the one-way face fingerprint while
  // the ban lasts, so ban evasion stays detectable after the erasure.
  await tx.execute(sql`
    UPDATE account_deletions SET keep_face_fingerprint = true
     WHERE user_id = ${memberId}::uuid AND status = 'scheduled'`);
  await tx.execute(sql`
    INSERT INTO risk_devices (fingerprint_hash, banned_at, ban_reason, banned_by, ban_approval_id)
    SELECT DISTINCT d.fingerprint_hash, now(), ${reasonCode}, ${requestedBy}::uuid, ${approvalId}::uuid
      FROM devices d WHERE d.user_id = ${memberId}::uuid
    ON CONFLICT (fingerprint_hash) DO UPDATE
       SET banned_at = now(), ban_reason = EXCLUDED.ban_reason, banned_by = EXCLUDED.banned_by,
           ban_approval_id = EXCLUDED.ban_approval_id
     WHERE risk_devices.banned_at IS NULL`);
  await tx.execute(sql`
    UPDATE profiles SET is_hidden = true, hidden_reason = 'banned'
     WHERE user_id = ${memberId}::uuid AND NOT is_hidden`);
  const after = afterCommit(
    deps,
    async () => {
      await deps.deny.deny(revoked);
      await deps.signal.changed(memberId, 'banned');
      await deps.billing.cancelWebSubscriptionAtPeriodEnd(memberId);
    },
    'member ban',
  );
  return { banId: ban!.id, actionId: action!.id, after };
};

/** A reason code that is not an active sanction reason refuses the request (rule 15). */
const checkReason = async (tx: Tx, code: string) =>
  (await sanctionMessage(tx, code)) === undefined
    ? fieldError('reason_code', 'Not an active sanction reason.')
    : null;

interface BanChange extends Record<string, unknown> {
  reason_code: string;
  /** P-0681: set only by MOD-09's case adapter, never by A11's route. */
  case_id?: string;
  ladder_suggestion?: unknown;
  off_ladder_reason?: string;
}

export const memberBanExecutor = (deps: BanExecutorDeps): ApprovalExecutor<BanChange> => ({
  action: 'member.ban',
  permissionKey: 'users.ban',
  targetType: 'user',
  parse: (change) => {
    const raw = (change ?? {}) as Record<string, unknown>;
    const code = raw.reason_code;
    if (typeof code !== 'string' || !/^[a-z_]{3,40}$/.test(code)) return null;
    const caseId = uuidOr(raw.case_id);
    if (caseId === null) return null;
    const off = raw.off_ladder_reason;
    if (off !== undefined && (typeof off !== 'string' || caseId === undefined)) return null;
    if (raw.ladder_suggestion !== undefined && caseId === undefined) return null;
    return {
      reason_code: code,
      ...(caseId ? { case_id: caseId } : {}),
      ...(raw.ladder_suggestion !== undefined ? { ladder_suggestion: raw.ladder_suggestion } : {}),
      ...(typeof off === 'string' ? { off_ladder_reason: off } : {}),
    };
  },
  async current(tx, targetId) {
    const member = targetId ? await lockMember(tx, targetId) : null;
    return member ? { status: member.status } : null;
  },
  async check(tx, targetId, change) {
    const member = targetId ? await lockMember(tx, targetId) : null;
    if (member?.status === 'banned')
      return refuse('illegal_state', 'The account is already banned.');
    // P-0797: users ties deletion_pending to deletion_scheduled_for (CHECK), so a ban cannot be
    // set on an account whose deletion is scheduled (GAP-MOD16-64 asks whether it should be).
    if (member?.status === 'deletion_pending') {
      return refuse(
        'illegal_state',
        'The account is scheduled for deletion; cancel the scheduled deletion first, or erase now.',
      );
    }
    return checkReason(tx, change.reason_code);
  },
  afterRequest: (tx, { approvalId, targetId }) =>
    refusePending(tx, 'member.ban', targetId, approvalId),
  scopeOf: (tx, targetId) => (targetId ? memberScope(tx, targetId) : Promise.resolve({})),
  async execute(tx, { approvalId, targetId, change, requestedBy, audit }) {
    const memberId = targetId!;
    if (change.case_id && !deps.caseLink) throw linkMissing();
    const before = await lockMember(tx, memberId);
    const { banId, actionId, after } = await banMember(tx, deps, {
      memberId,
      reasonCode: change.reason_code,
      approvalId,
      requestedBy,
      ...(change.case_id
        ? {
            caseLink: {
              caseId: change.case_id,
              ...(change.ladder_suggestion !== undefined
                ? { ladderSuggestion: change.ladder_suggestion }
                : {}),
              ...(change.off_ladder_reason ? { offLadderReason: change.off_ladder_reason } : {}),
            },
          }
        : {}),
    });
    if (change.case_id) {
      await deps.caseLink!.banExecuted(tx, {
        caseId: change.case_id,
        approvalId,
        actionId,
        reasonCode: change.reason_code,
        requestedBy,
        audit,
      });
    }
    return {
      before: { status: before?.status ?? null },
      after: { status: 'banned', ban_id: banId, reason_code: change.reason_code },
      plain: ['status', 'ban_id', 'reason_code'],
      afterCommit: after,
    };
  },
  async onClosed(tx, { approvalId, status, audit }) {
    const [row] = await tx.execute<{ case_id: string | null }>(sql`
      SELECT payload->'after'->>'case_id' AS case_id FROM admin_approvals
       WHERE id = ${approvalId}::uuid`);
    if (row?.case_id && deps.caseLink) {
      await deps.caseLink.approvalClosed(tx, { caseId: row.case_id, approvalId, status, audit });
    }
  },
});

interface UnbanChange extends Record<string, unknown> {
  member_id: string;
  /** P-0681: set only by MOD-09's appeal adapter (rule 25), with the appeal's case. */
  appeal_id?: string;
  case_id?: string;
  /** The overturning admin's note and member message, applied when the unban runs. */
  decision_note?: string | null;
  member_message_key?: string | null;
}

/** The ban row with its member, locked; null when it is not a ban. */
const lockBan = async (tx: Tx, banId: string) => {
  const [row] = await tx.execute<{
    user_id: string;
    lifted_at: string | null;
    approval_id: string | null;
    action_id: string | null;
  }>(sql`
    SELECT r.user_id::text AS user_id, r.lifted_at::text AS lifted_at,
           m.approval_id::text AS approval_id, r.action_id::text AS action_id
      FROM account_restrictions r LEFT JOIN moderation_actions m ON m.id = r.action_id
     WHERE r.id = ${banId}::uuid AND r.kind = 'banned' FOR UPDATE OF r`);
  return row ?? null;
};

export const memberUnbanExecutor = (deps: BanExecutorDeps): ApprovalExecutor<UnbanChange> => ({
  action: 'member.unban',
  permissionKey: 'users.ban',
  targetType: 'account_restriction',
  parse: (change) => {
    const raw = (change ?? {}) as Record<string, unknown>;
    const id = raw.member_id;
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    const appealId = uuidOr(raw.appeal_id);
    const caseId = uuidOr(raw.case_id);
    if (appealId === null || caseId === null) return null;
    // An appeal's unban names both, or neither; only it carries the decision's note and message.
    if ((appealId === undefined) !== (caseId === undefined)) return null;
    const textOr = (value: unknown) =>
      value === undefined || value === null || typeof value === 'string' ? value : false;
    const note = textOr(raw.decision_note);
    const key = textOr(raw.member_message_key);
    if (note === false || key === false) return null;
    if (!appealId && (note !== undefined || key !== undefined)) return null;
    return {
      member_id: id,
      ...(appealId && caseId
        ? {
            appeal_id: appealId,
            case_id: caseId,
            decision_note: note ?? null,
            member_message_key: key ?? null,
          }
        : {}),
    };
  },
  async current(tx, targetId, change) {
    const ban = targetId ? await lockBan(tx, targetId) : null;
    return ban && ban.user_id === change.member_id ? { lifted_at: ban.lifted_at } : null;
  },
  async check(tx, targetId) {
    const ban = targetId ? await lockBan(tx, targetId) : null;
    if (ban?.lifted_at) return refuse('illegal_state', 'The ban is already lifted.');
    return null;
  },
  afterRequest: (tx, { approvalId, targetId }) =>
    refusePending(tx, 'member.unban', targetId, approvalId),
  scopeOf: (_tx, _targetId, change) => memberScope(_tx, change.member_id),
  async execute(tx, { approvalId, targetId, change, requestedBy, audit }) {
    const banId = targetId!;
    const memberId = change.member_id;
    if (change.appeal_id && !deps.caseLink) throw linkMissing();
    const member = await lockMember(tx, memberId);
    const ban = await lockBan(tx, banId);
    await tx.execute(sql`
      UPDATE account_restrictions SET lifted_at = now(), lifted_by = ${requestedBy}::uuid
       WHERE id = ${banId}::uuid`);
    const [unban] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                      target_id, action, reason_code, reverses_action_id,
                                      approval_id)
      SELECT ${change.case_id ?? null}::uuid, 'admin', ${requestedBy}::uuid, ${memberId}::uuid,
             'user', ${memberId}::uuid, 'unban', r.reason_code, r.action_id, ${approvalId}::uuid
        FROM account_restrictions r WHERE r.id = ${banId}::uuid
      RETURNING id::text AS id`);
    await tx.execute(
      sql`UPDATE face_templates SET retained_for_ban = false WHERE user_id = ${memberId}::uuid`,
    );
    // Only the device bans this ban set; a device another ban holds stays banned.
    if (ban?.approval_id) {
      await tx.execute(sql`
        UPDATE risk_devices SET banned_at = NULL, ban_reason = NULL, banned_by = NULL,
               ban_approval_id = NULL
         WHERE ban_approval_id = ${ban.approval_id}::uuid`);
    }
    const status = await settleAccountStatus(tx, memberId, member?.status ?? 'banned', {
      liftingBan: true,
    });
    // GAP-MOD16-62 (P-0797): keeping the fingerprint needs a live ban. Lifted (an unban or an
    // overturned appeal) with no other ban left, a scheduled deletion no longer keeps it. The
    // status alone cannot say so: a banned member with a scheduled deletion is deletion_pending.
    await tx.execute(sql`
      UPDATE account_deletions SET keep_face_fingerprint = false
       WHERE user_id = ${memberId}::uuid AND status = 'scheduled'
         AND NOT EXISTS (SELECT 1 FROM account_restrictions r
                          WHERE r.user_id = ${memberId}::uuid AND r.kind = 'banned'
                            AND r.lifted_at IS NULL)`);
    if (status !== 'suspended' && status !== 'banned') {
      // A suspension lifted while banned left its hide (the status stayed banned): both go now.
      await unhideProfile(tx, memberId, 'banned');
      await unhideProfile(tx, memberId, 'suspended');
    }
    if (change.appeal_id && change.case_id) {
      await deps.caseLink!.unbanExecuted(tx, {
        appealId: change.appeal_id,
        caseId: change.case_id,
        approvalId,
        actionId: unban!.id,
        requestedBy,
        decisionNote: change.decision_note ?? null,
        memberMessageKey: change.member_message_key ?? null,
        audit,
      });
    }
    return {
      before: { lifted: false, status: member?.status ?? null },
      after: { lifted: true, status },
      plain: ['lifted', 'status'],
      afterCommit: afterCommit(deps, () => deps.signal.changed(memberId, status), 'member unban'),
    };
  },
  async onClosed(tx, { approvalId, status, audit }) {
    const [row] = await tx.execute<{ appeal_id: string | null; case_id: string | null }>(sql`
      SELECT payload->'after'->>'appeal_id' AS appeal_id, payload->'after'->>'case_id' AS case_id
        FROM admin_approvals WHERE id = ${approvalId}::uuid`);
    if (row?.appeal_id && row.case_id && deps.caseLink) {
      await deps.caseLink.approvalClosed(tx, {
        caseId: row.case_id,
        appealId: row.appeal_id,
        approvalId,
        status,
        audit,
      });
    }
  },
});

interface DuplicateChange extends Record<string, unknown> {
  keep_id: string;
  outcome: 'ban_evasion' | 'innocent';
  reason_code?: string;
}

export const memberDuplicateExecutor = (
  deps: BanExecutorDeps,
): ApprovalExecutor<DuplicateChange> => ({
  action: 'member.duplicate.resolve',
  permissionKey: 'users.merge',
  // GAP-MOD05-21: a ban-evasion close is a ban, so its approver needs users.ban in the closed
  // account's scope, as member.ban's approver does (rule 33).
  alsoNeeds: (change) => (change.outcome === 'ban_evasion' ? ['users.ban'] : []),
  targetType: 'user',
  parse: (change) => {
    const c = (change ?? {}) as Record<string, unknown>;
    if (typeof c.keep_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(c.keep_id)) return null;
    if (c.outcome !== 'ban_evasion' && c.outcome !== 'innocent') return null;
    if (c.outcome === 'ban_evasion' && typeof c.reason_code !== 'string') return null;
    return {
      keep_id: c.keep_id,
      outcome: c.outcome,
      ...(typeof c.reason_code === 'string' ? { reason_code: c.reason_code } : {}),
    };
  },
  async current(tx, targetId) {
    const member = targetId ? await lockMember(tx, targetId) : null;
    return member ? { status: member.status } : null;
  },
  async check(tx, targetId, change) {
    if (change.keep_id === targetId) return fieldError('close_id', 'Must differ from keep_id.');
    if (!(await lockMember(tx, change.keep_id))) {
      return refuse('not_found', 'The account to keep does not exist.');
    }
    const member = targetId ? await lockMember(tx, targetId) : null;
    if (change.outcome === 'innocent') {
      // Placeholder rule (coordinator, 12 Dec 2026): no silent deletion without the notice rule
      // 16 promises; production refuses until a template exists (GAP-MOD05-13).
      if (deps.appEnv === 'production') {
        return refuse(
          'illegal_state',
          'No notice template for a closed duplicate yet (GAP-MOD05-13).',
        );
      }
      if (member?.status === 'deletion_pending') {
        return refuse('illegal_state', 'The account is already scheduled for deletion.');
      }
      // GAP-MOD16-62 (P-0797): an innocent close would erase a banned account's fingerprint.
      if (member?.status === 'banned') {
        return refuse(
          'illegal_state',
          'The account is banned; resolve it as ban evasion or unban first.',
        );
      }
      return null;
    }
    if (member?.status === 'banned')
      return refuse('illegal_state', 'The account is already banned.');
    // P-0797: users ties deletion_pending to deletion_scheduled_for (CHECK), so a ban cannot be
    // set on an account whose deletion is scheduled (GAP-MOD16-64 asks whether it should be).
    if (member?.status === 'deletion_pending') {
      return refuse(
        'illegal_state',
        'The account is scheduled for deletion; cancel the scheduled deletion first, or erase now.',
      );
    }
    return checkReason(tx, change.reason_code!);
  },
  scopeOf: (tx, targetId) => (targetId ? memberScope(tx, targetId) : Promise.resolve({})),
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const memberId = targetId!;
    const before = await lockMember(tx, memberId);
    if (change.outcome === 'ban_evasion') {
      const { banId, after } = await banMember(tx, deps, {
        memberId,
        reasonCode: change.reason_code!,
        reason: `duplicate of ${change.keep_id}`,
        approvalId,
        requestedBy,
      });
      return {
        before: { status: before?.status ?? null },
        after: { status: 'banned', outcome: 'ban_evasion', ban_id: banId, keep_id: change.keep_id },
        plain: ['status', 'outcome', 'ban_id', 'keep_id'],
        afterCommit: after,
      };
    }
    // Rule 16, innocent: the account is scheduled for deletion with the grace of
    // `deletion.grace_days` (P-1000; pinned to 14 by its bounds, as the CHECK ties `scheduled_for`
    // to `requested_at`); nothing moves to the account kept.
    const [deletion] = await tx.execute<{ id: string }>(sql`
      INSERT INTO account_deletions (user_id, reasons, source, requested_by_admin, approval_id,
                                     requested_at, scheduled_for, keep_face_fingerprint)
      VALUES (${memberId}::uuid, '{duplicate}', 'admin_duplicate', ${requestedBy}::uuid,
              ${approvalId}::uuid, now(), now() + make_interval(days => COALESCE((
                   SELECT (rc.value)::int FROM remote_config rc
                    WHERE rc.key = 'deletion.grace_days' AND jsonb_typeof(rc.value) = 'number'
                      AND (rc.value)::numeric = trunc((rc.value)::numeric)), 14)), false)
      RETURNING id::text AS id`);
    // `users` ties `deletion_pending` to `deletion_scheduled_for` (CHECK): the same date.
    await tx.execute(sql`
      UPDATE users u SET status = 'deletion_pending', deletion_scheduled_for = d.scheduled_for
        FROM account_deletions d WHERE d.id = ${deletion!.id}::uuid AND u.id = ${memberId}::uuid`);
    await tx.execute(sql`
      UPDATE profiles SET is_hidden = true, hidden_reason = 'deletion_pending'
       WHERE user_id = ${memberId}::uuid AND NOT is_hidden`);
    return {
      before: { status: before?.status ?? null },
      after: {
        status: 'deletion_pending',
        outcome: 'innocent',
        deletion_id: deletion!.id,
        keep_id: change.keep_id,
      },
      plain: ['status', 'outcome', 'deletion_id', 'keep_id'],
      afterCommit: afterCommit(
        deps,
        () => deps.signal.changed(memberId, 'deletion_pending'),
        'member duplicate',
      ),
    };
  },
});

/** Registers the three MOD-05 approval executors (main.ts and the tests). */
export const registerMemberAdminExecutors = (registry: ApprovalRegistry, deps: BanExecutorDeps) => {
  registry.register(memberBanExecutor(deps));
  registry.register(memberUnbanExecutor(deps));
  registry.register(memberDuplicateExecutor(deps));
};
