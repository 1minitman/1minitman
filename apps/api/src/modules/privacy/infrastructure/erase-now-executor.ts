import { forgetEndedSessionsPushTokens, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { denyAfterCommit } from '../../../platform/auth/deny-after-commit';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import type { DeletionSessions } from '../application/ports';
import { DELETION_REVOKE_REASON } from '../domain/deletions';
import type { RevokeSessions } from './member-deletion-store';

// "Erase now" needs a second admin (MOD-16 plan rule 20, §4.1 admin table; [ADM A36]; [TR §7.3];
// MOD-16-API-04, TRX-407; coordinator rulings Q1, Q4 and Q5 of 16 Dec 2026). `users.erase` is
// seeded with requires_reason, requires_approval and requires_reauth, so the route's guard asks for
// a fresh step-up and the route files a request with MOD-01's engine; the engine writes
// `privacy.erase_now.request`, and on approval runs `execute` and writes `privacy.erase_now`. The
// requester cannot approve (the engine, rule 32).
//
// - Target: the member's `users` row. Touched fields: `status` and `deletion_scheduled_for`, so a
//   Keep, a new request or a sanction in between refuses the approval (rule 34).
// - Checked when asked and again when approved (`check`): no legal hold covers the member, live or
//   waiting for approval (`has_legal_hold()`, rule 19); the account is not onboarding or erased; a
//   `deletion_pending` account has its scheduled row. Refusals are 409 `illegal_state`.
// - Execution, in the approval's transaction: the member's scheduled row becomes due now, or a new
//   row is written due now. Only an `admin_erase` row may be due before day 14 (migration 0196,
//   ck_deletion_schedule), and only a `member` row carries a re-auth method (ck_deletion_source),
//   so a member's own scheduled row becomes `admin_erase` with no method: its source, method and
//   date before are in the `privacy.erase_now` audit row (GAP-MOD16-35). The account becomes
//   `deletion_pending` due now and the profile is hidden as at a member's request (rule 14).
// - Sessions (coordinator ruling, 16 Dec 2026): in the same transaction every live session of the
//   member is locked, put on the deny list and revoked as `deletion`, with its push tokens
//   forgotten, exactly as the member path does (rule 14). A deny-list failure throws 503
//   `dependency_unavailable`: the engine rolls the change back and marks the approval `failed`,
//   to be retried. No N20 is queued (GAP-MOD16-36).
//   Nothing is erased here: `erasure.run` (MOD-16-WRK-02) erases due rows, skipping held members.

export const ERASE_NOW_ACTION = 'privacy.erase_now';
export const ERASE_NOW_PERMISSION = 'users.erase';

const change = z
  .object({ status: z.literal('deletion_pending'), deletion_scheduled_for: z.literal('now') })
  .strict();
type EraseNowChange = z.infer<typeof change>;

/** The change every request carries: the member is due for erasure at approval. */
export const ERASE_NOW_CHANGE: EraseNowChange = {
  status: 'deletion_pending',
  deletion_scheduled_for: 'now',
};

interface LockedMember {
  status: string;
  deletion_scheduled_for: string | null;
  held: boolean;
}

interface ScheduledRow {
  id: string;
  source: string;
  reauth_method: string | null;
  scheduled_for: string;
}

const lockMember = async (tx: Tx, id: string | null): Promise<LockedMember | undefined> => {
  if (id === null) return undefined;
  const rows = (await tx.execute(sql`
    SELECT status::text AS status, deletion_scheduled_for::text AS deletion_scheduled_for,
           has_legal_hold('user', id) AS held
      FROM users WHERE id = ${id}::uuid AND deleted_at IS NULL
     FOR UPDATE`)) as unknown as LockedMember[];
  return rows[0];
};

const scheduledRow = async (tx: Tx, id: string): Promise<ScheduledRow | undefined> => {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, source, reauth_method, scheduled_for::text AS scheduled_for
      FROM account_deletions
     WHERE user_id = ${id}::uuid AND status = 'scheduled'
     FOR UPDATE`)) as unknown as ScheduledRow[];
  return rows[0];
};

/** A refusal of an executor's own rule (the engine's `ApprovalCheckRefusal`). */
type ApprovalCheckRefusal = NonNullable<
  Awaited<ReturnType<NonNullable<ApprovalExecutor['check']>>>
>;

const iso = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/** The statuses "Erase now" never acts on: a sign-up not finished, and an erased account. */
const NOT_ERASABLE = new Set(['onboarding', 'deleted']);

/** Rule 20 and the state of the account, on the locked row (null: may go on). */
const refusal = async (
  tx: Tx,
  id: string,
  member: LockedMember,
): Promise<ApprovalCheckRefusal | null> => {
  if (member.held) {
    return { code: 'illegal_state', details: { detail: 'A legal hold covers this member.' } };
  }
  if (NOT_ERASABLE.has(member.status)) {
    return { code: 'illegal_state', details: { detail: 'This account cannot be erased now.' } };
  }
  if (member.status === 'deletion_pending' && !(await scheduledRow(tx, id))) {
    return { code: 'illegal_state', details: { detail: 'The deletion is no longer scheduled.' } };
  }
  return null;
};

/** The token service's deny list and revocation (MOD-03), as the member path uses them. */
export interface EraseNowSessions {
  deny: DeletionSessions['deny'];
  revoke: RevokeSessions;
  /** Where a deny-list write that fails after the commit is logged (P-1399). */
  logger?: Pick<Logger, 'error'>;
}

/**
 * Rule 14's session step, in the caller's transaction: every live session is locked and revoked
 * as `deletion`, with its push tokens forgotten. Also used by a privacy request's completion into
 * a deletion (P-0703, rule 30). Answers the ended sessions; the caller puts them on the deny list
 * after its commit (P-1399, TRX-1174), since the database revoke is what the member guard reads
 * (P-1395).
 */
export const endSessions = async (
  tx: Tx,
  memberId: string,
  sessions: EraseNowSessions,
): Promise<string[]> => {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id FROM sessions
     WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL
     ORDER BY id
     FOR UPDATE`)) as unknown as { id: string }[];
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) return ids;
  await forgetEndedSessionsPushTokens(tx, memberId, ids);
  await sessions.revoke(tx, { memberId, reason: DELETION_REVOKE_REASON, sessionIds: ids });
  return ids;
};

export const createEraseNowExecutor = (
  sessions: EraseNowSessions,
): ApprovalExecutor<EraseNowChange> => ({
  action: ERASE_NOW_ACTION,
  permissionKey: ERASE_NOW_PERMISSION,
  targetType: 'users',
  parse: (value) => change.safeParse(value).data ?? null,

  async current(tx, id) {
    const member = await lockMember(tx, id);
    return member
      ? { status: member.status, deletion_scheduled_for: iso(member.deletion_scheduled_for) }
      : null;
  },

  async check(tx, id) {
    const member = await lockMember(tx, id);
    if (!member || id === null) return null;
    return refusal(tx, id, member);
  },

  async execute(tx, { approvalId, targetId, requestedBy }) {
    if (targetId === null) throw new Error('erase now has no member');
    const member = await lockMember(tx, targetId);
    if (!member) throw new ProblemError('not_found');
    // The engine ran `check` just before; this keeps the rule inside the change itself.
    const refused = await refusal(tx, targetId, member);
    if (refused)
      throw new ProblemError(refused.code, refused.details as ProblemDetails | undefined);

    const scheduled = await scheduledRow(tx, targetId);
    let deletionId: string;
    if (scheduled) {
      const [row] = (await tx.execute(sql`
        UPDATE account_deletions
           SET source = 'admin_erase', reauth_method = NULL, scheduled_for = now(),
               requested_by_admin = ${requestedBy}::uuid, approval_id = ${approvalId}::uuid,
               -- GAP-MOD16-62 (P-0797): a ban keeps the fingerprint; it is never cleared here.
               keep_face_fingerprint = keep_face_fingerprint OR
                 EXISTS (SELECT 1 FROM account_restrictions r
                        WHERE r.user_id = ${targetId}::uuid AND r.kind = 'banned' AND r.lifted_at IS NULL)
         WHERE id = ${scheduled.id}::uuid
         RETURNING id::text AS id`)) as unknown as { id: string }[];
      deletionId = row!.id;
    } else {
      const [row] = (await tx.execute(sql`
        INSERT INTO account_deletions (user_id, reauth_method, status, requested_at, scheduled_for,
                                       source, requested_by_admin, approval_id, previous_status,
                                       keep_face_fingerprint)
        VALUES (${targetId}::uuid, NULL, 'scheduled', now(), now(), 'admin_erase',
                ${requestedBy}::uuid, ${approvalId}::uuid, ${member.status}::account_status_t,
                EXISTS (SELECT 1 FROM account_restrictions r
                        WHERE r.user_id = ${targetId}::uuid AND r.kind = 'banned' AND r.lifted_at IS NULL))
        RETURNING id::text AS id`)) as unknown as { id: string }[];
      deletionId = row!.id;
    }
    const [after] = (await tx.execute(sql`
      UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now()
       WHERE id = ${targetId}::uuid
       RETURNING deletion_scheduled_for::text AS due`)) as unknown as { due: string }[];
    // Rule 14: hidden at once; a profile already hidden keeps its own reason.
    await tx.execute(sql`
      UPDATE profiles SET is_hidden = true, hidden_reason = 'deletion_pending'
       WHERE user_id = ${targetId}::uuid AND NOT is_hidden`);
    const ended = await endSessions(tx, targetId, sessions);

    return {
      before: {
        status: member.status,
        deletion_scheduled_for: iso(member.deletion_scheduled_for),
        deletion_source: scheduled?.source ?? null,
        reauth_method: scheduled?.reauth_method ?? null,
        scheduled_for: iso(scheduled?.scheduled_for ?? null),
      },
      after: {
        status: 'deletion_pending',
        deletion_scheduled_for: iso(after?.due ?? null),
        deletion_id: deletionId,
        deletion_source: 'admin_erase',
        reauth_method: null,
        scheduled_for: iso(after?.due ?? null),
        sessions_revoked: ended.length,
      },
      plain: [
        'status',
        'deletion_scheduled_for',
        'deletion_id',
        'deletion_source',
        'reauth_method',
        'scheduled_for',
        'sessions_revoked',
      ],
      // P-1399 (TRX-1174): the deny list after the approval commits, retried; the revoke above
      // already refuses the sessions.
      afterCommit: async () => {
        await denyAfterCommit(sessions.deny, ended, sessions.logger, 'an erase-now approval');
      },
    };
  },
});

/** Registers the erase-now executor with the MOD-01 engine; called once at start-up. */
export const registerPrivacyExecutors = (
  registry: ApprovalRegistry,
  sessions: EraseNowSessions,
): void => {
  registry.register(createEraseNowExecutor(sessions));
};
