import { linkHeaders } from '../../../platform/storage/link-headers';
import type { Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { DEFAULT_DOWNLOAD_URL_SECONDS, type ObjectStorage } from '../../../platform/storage';
import type {
  AgeCheckDecideAnswer,
  AgeCheckDocumentView,
  AgeCheckRequestInput,
  AgeCheckView,
} from '../application/case-extras';
import type { AuditFn } from '../../admin-access';
import type { CaseActor, RestrictionPort } from '../application/ports';
import { caseInScope } from './case-store';

// The console's age check in PostgreSQL (MOD-09-API-06b, P-0490; rule 19, [OD-33]; GAP-MOD09-06,
// GAP-MOD09-46 to GAP-MOD09-49, TRX-282). A possible minor is asked for an ID: the profile is
// hidden (`age_check`, never replacing another reason), the case waits as `awaiting_member`, and
// migration 0102's visibility guard keeps the profile hidden until a check passes. Every statement
// runs in the caller's audited admin transaction, under the member's media lock (the lock A13
// takes before it hides or shows a profile).

/** The ban reason a failed check sanctions with (`decision_reasons` sanction `minor`). */
export const AGE_CHECK_BAN_REASON = 'minor';
export const AGE_CHECK_DUE_DAYS_KEY = 'cases.age_check_due_days';

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const lockMember = (tx: Tx, memberId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${memberId}`}, 0))`);

/** One age check as the contract shows it. */
export const ageCheckView = async (tx: Tx, ageCheckId: string): Promise<AgeCheckView> => {
  const [row] = await tx.execute<{
    id: string;
    case_id: string | null;
    status: AgeCheckView['status'];
    due_at: string | null;
    submitted_at: string | null;
    decided_at: string | null;
    decided_by: string | null;
    decided_by_name: string | null;
  }>(sql`
    SELECT r.id::text AS id, r.case_id::text AS case_id, r.status, ${iso(sql`r.due_at`)} AS due_at,
           ${iso(sql`r.submitted_at`)} AS submitted_at, ${iso(sql`r.decided_at`)} AS decided_at,
           r.decided_by::text AS decided_by, a.display_name AS decided_by_name
      FROM age_verification_requests r
      LEFT JOIN admin_users a ON a.id = r.decided_by
     WHERE r.id = ${ageCheckId}::uuid`);
  const { decided_by: by, decided_by_name: name, ...view } = row!;
  return { ...view, decided_by: by ? { admin_id: by, display_name: name ?? '' } : null };
};

/** The period in days, or 503 while the key is not set (GAP-MOD09-46, PLACEHOLDER). */
const dueDays = async (tx: Tx): Promise<number> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = ${AGE_CHECK_DUE_DAYS_KEY}`);
  const days = row?.value;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1) {
    throw new ProblemError(
      'dependency_unavailable',
      {
        detail: 'The age-check period is not set yet (cases.age_check_due_days).',
      },
      { expected: true },
    );
  }
  return days;
};

/**
 * The request's reason against `decision_reasons` (domain `age_check`): 503 while the domain has
 * no active code (GAP-MOD09-47, PLACEHOLDER), 422 for a code it does not hold or a member message
 * other than the code's own.
 */
const checkReason = async (tx: Tx, input: AgeCheckRequestInput): Promise<void> => {
  const reasons = await tx.execute<{ code: string; member_message_key: string | null }>(sql`
    SELECT code, member_message_key FROM decision_reasons
     WHERE domain = 'age_check' AND is_active`);
  if (reasons.length === 0) {
    throw new ProblemError(
      'dependency_unavailable',
      {
        detail: 'No age-check reason is set up yet (decision_reasons, domain age_check).',
      },
      { expected: true },
    );
  }
  const reason = reasons.find((row) => row.code === input.reason_code);
  if (!reason) {
    throw new ProblemError('validation', {
      errors: [{ path: 'reason_code', code: 'not_allowed', message: 'Unknown age-check reason' }],
    });
  }
  if (reason.member_message_key && reason.member_message_key !== input.member_message_key) {
    throw new ProblemError('validation', {
      errors: [
        {
          path: 'member_message_key',
          code: 'not_allowed',
          message: "The member message is the reason's own",
        },
      ],
    });
  }
};

/** Opens an age check on the actor's claimed report case (rule 19). */
export const requestAgeCheck = async (
  tx: Tx,
  actor: CaseActor,
  caseId: string,
  input: AgeCheckRequestInput,
): Promise<{ view: AgeCheckView; memberId: string }> => {
  const row = await caseInScope(tx, actor, caseId, { lock: true });
  if (row.status === 'claimed' && row.claimed_by !== actor.adminId) {
    throw new ProblemError('already_claimed');
  }
  const [subject] = await tx.execute<{ member: string | null }>(sql`
    SELECT subject_user_id::text AS member FROM moderation_cases WHERE id = ${caseId}::uuid`);
  if (row.kind !== 'report' || row.status !== 'claimed' || !subject?.member) {
    throw new ProblemError('illegal_state', {
      detail: 'Only a report case you have claimed, about a member, can ask for an age check.',
    });
  }
  const memberId = subject.member;
  const days = await dueDays(tx);
  await checkReason(tx, input);
  await lockMember(tx, memberId);
  const [opened] = await tx.execute<{ id: string }>(sql`
    INSERT INTO age_verification_requests (user_id, case_id, status, requested_by, due_at,
                                           member_message_key)
    VALUES (${memberId}::uuid, ${caseId}::uuid, 'open', ${actor.adminId}::uuid,
            now() + make_interval(days => ${days}), ${input.member_message_key})
    ON CONFLICT (user_id) WHERE status = 'open' DO NOTHING
    RETURNING id::text AS id`);
  if (!opened) throw new ProblemError('already_requested');
  // Never replaces another reason: a profile hidden already stays hidden as it is, and 0102's
  // guard keeps it hidden whatever lifts that reason while the check is not passed.
  await tx.execute(sql`
    UPDATE profiles SET is_hidden = true, hidden_reason = 'age_check'
     WHERE user_id = ${memberId}::uuid AND NOT is_hidden`);
  await tx.execute(sql`
    UPDATE moderation_cases SET status = 'awaiting_member' WHERE id = ${caseId}::uuid`);
  await tx.execute(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code)
    VALUES (${caseId}::uuid, 'admin', ${actor.adminId}::uuid, ${memberId}::uuid, 'user',
            ${memberId}::uuid, 'request_age_check', ${input.reason_code})`);
  return { view: await ageCheckView(tx, opened.id), memberId };
};

/**
 * Decides an open age check whose ID was sent. Passed: the request is decided, the profile shows
 * again where `age_check` hid it (0102's guard lets it: the newest check is passed), and the case
 * goes back to the decider as claimed, for the report's own decision. Failed: the request is
 * decided, the profile stays hidden (the guard holds it), and the member is banned with reason
 * `minor` through MOD-05 (rule 19): applied, or sent for a second admin (202). While MOD-05's
 * commands are missing the port answers 503 and nothing changes.
 */
export const decideAgeCheck = async (
  tx: Tx,
  actor: CaseActor,
  ageCheckId: string,
  result: 'passed' | 'failed',
  restrictions: RestrictionPort,
  audit: AuditFn,
): Promise<{
  answer: AgeCheckDecideAnswer;
  caseId: string;
  memberId: string;
  /** P-0681: the ban request's announcement, after the transaction commits. */
  afterCommit?: () => Promise<void>;
}> => {
  const [request] = await tx.execute<{
    member: string;
    case_id: string | null;
    status: string;
    sent: boolean;
  }>(sql`
    SELECT user_id::text AS member, case_id::text AS case_id, status,
           submitted_at IS NOT NULL AS sent
      FROM age_verification_requests WHERE id = ${ageCheckId}::uuid
       FOR UPDATE`);
  if (!request?.case_id) throw new ProblemError('not_found');
  await caseInScope(tx, actor, request.case_id, { lock: true });
  if (request.status !== 'open' || !request.sent) {
    throw new ProblemError('illegal_state', {
      detail: 'Only an open age check whose ID was sent can be decided.',
    });
  }
  await lockMember(tx, request.member);
  await tx.execute(sql`
    UPDATE age_verification_requests
       SET status = ${result}, decided_at = now(), decided_by = ${actor.adminId}::uuid
     WHERE id = ${ageCheckId}::uuid`);
  const done = { caseId: request.case_id, memberId: request.member };
  if (result === 'passed') {
    await tx.execute(sql`
      UPDATE profiles SET is_hidden = false, hidden_reason = NULL
       WHERE user_id = ${request.member}::uuid AND hidden_reason = 'age_check'`);
    await tx.execute(sql`
      UPDATE moderation_cases
         SET status = 'claimed', claimed_by = ${actor.adminId}::uuid, claimed_at = now()
       WHERE id = ${request.case_id}::uuid`);
    return { ...done, answer: { kind: 'decided', ageCheck: await ageCheckView(tx, ageCheckId) } };
  }
  const sanction = await restrictions.apply(
    tx,
    actor,
    {
      caseId: request.case_id,
      memberId: request.member,
      action: 'ban',
      reasonCode: AGE_CHECK_BAN_REASON,
    },
    audit,
  );
  if (sanction.kind === 'pending_approval') {
    // Rule 20 (P-0681): the case waits for the ban, claimed by the admin who decided the check.
    await tx.execute(sql`
      UPDATE moderation_cases
         SET status = 'claimed', claimed_by = ${actor.adminId}::uuid,
             claimed_at = coalesce(claimed_at, now()),
             pending_approval_id = ${sanction.approvalId}::uuid
       WHERE id = ${request.case_id}::uuid`);
    return {
      ...done,
      ...(sanction.afterCommit ? { afterCommit: sanction.afterCommit } : {}),
      answer: {
        kind: 'pending_approval',
        approvalId: sanction.approvalId,
        expiresAt: sanction.expiresAt,
      },
    };
  }
  return { ...done, answer: { kind: 'decided', ageCheck: await ageCheckView(tx, ageCheckId) } };
};

/**
 * The life of a document link when `storage.download_url_seconds` is not read: the console's
 * 5-minute download ([ADM A01]); the key is bounded to at most 300 (migration 0281, P-0993).
 */
export const AGE_CHECK_DOCUMENT_SECONDS = DEFAULT_DOWNLOAD_URL_SECONDS;

/**
 * A signed link to the ID a member sent (GAP-MOD09-23, GAP-MOD09-61): the `originals` object at
 * `media_assets.storage_key`, for 5 minutes. Only while the request holds a sent ID (409
 * `illegal_state` when none was sent) whose media is processed and active (409 `media_not_ready`:
 * a raw or unscanned upload is never signed). The ID is kept after the decision for
 * `retention.age_check_id_days` (365, DB-06: 12 months) and opens in that time; then
 * `retention.purge` deletes it and clears `media_id` (P-1053), and a sent ID that is gone (no
 * `media_id`, or its asset deleted or missing) is 404 `not_found`. 404 outside the actor's scope;
 * 503 when object storage is not set, checked last so the request's own state answers first.
 */
export const openAgeCheckDocument = async (
  tx: Tx,
  actor: CaseActor,
  ageCheckId: string,
  storage: Pick<ObjectStorage, 'presignDownload'> | undefined,
  /** The link's life in seconds (`storage.download_url_seconds`). */
  linkSeconds: number = AGE_CHECK_DOCUMENT_SECONDS,
): Promise<AgeCheckDocumentView> => {
  const [request] = await tx.execute<{
    member: string;
    case_id: string | null;
    media_id: string | null;
    sent: boolean;
  }>(sql`
    SELECT user_id::text AS member, case_id::text AS case_id, media_id::text AS media_id,
           submitted_at IS NOT NULL AS sent
      FROM age_verification_requests WHERE id = ${ageCheckId}::uuid`);
  if (!request?.case_id) throw new ProblemError('not_found');
  await caseInScope(tx, actor, request.case_id);
  if (!request.sent) {
    throw new ProblemError('illegal_state', {
      detail: 'This age check holds no ID: none was sent.',
    });
  }
  const gone = () =>
    new ProblemError('not_found', {
      detail: 'The ID sent for this age check was deleted when its retention ended.',
    });
  // P-1053: sent, then purged after its retention (media_id cleared) or its asset deleted.
  if (!request.media_id) throw gone();
  const [media] = await tx.execute<{
    status: string;
    key: string;
    mime: string;
    own: boolean;
    deleted: boolean;
  }>(
    sql`
      SELECT status::text AS status, storage_key AS key, mime_type AS mime,
             user_id = ${request.member}::uuid AS own,
             (deleted_at IS NOT NULL OR status = 'deleted') AS deleted
        FROM media_assets WHERE id = ${request.media_id}::uuid`,
  );
  if (!media || media.deleted) throw gone();
  // Defence in depth: the document is the member's own upload, never another member's media.
  if (!media.own) {
    throw new ProblemError('illegal_state', {
      detail: "This age check's document is not the member's own upload.",
    });
  }
  if (media.status !== 'active') {
    throw new ProblemError('media_not_ready', {
      detail: 'The ID has not been processed yet; only a processed file is opened.',
    });
  }
  if (!storage) {
    throw new ProblemError(
      'dependency_unavailable',
      {
        detail: 'Document links are off: object storage is not set.',
      },
      { expected: true },
    );
  }
  const link = storage.presignDownload(
    { bucket: 'originals', key: media.key },
    // P-1055 (TRX-831): the accepted type, and a PDF saved rather than shown (`linkHeaders`).
    { expiresInSeconds: linkSeconds, ...linkHeaders(media.mime) },
  );
  return { url: link.url, mime_type: media.mime, expires_at: link.expiresAt.toISOString() };
};
