import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { translate } from '@1minitman/i18n';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { ObjectStorage } from '../../../platform/storage';
import { withAuditedAdminTx } from '../../admin-access';
import type { CaseExtras, QaInput } from '../application/case-extras';
import type { CaseActor, CaseDecidedHook, RestrictionPort } from '../application/ports';
import { decideAgeCheck, openAgeCheckDocument, requestAgeCheck } from './age-check-store';
import { caseInScope } from './case-store';
import { unavailableRestrictions } from './restrictions';

// Watch and QA on A14 cases in PostgreSQL (MOD-09-API-06b, P-0490; GAP-MOD09-06, TRX-026,
// TRX-282). Every statement runs in the caller's admin transaction; the scope rule is the
// module's one `caseInScope` (rule 15, 404 outside it).

/** The bell type a watcher's notification carries (`admin_notifications.type`). */
export const CASE_DECIDED_NOTIFICATION = 'case.watched_decided';

const TITLE_MAX = 120;

/** Watches (`watching`) or stops watching the case; a repeat changes nothing. */
export const setWatch = async (
  tx: Tx,
  actor: CaseActor,
  caseId: string,
  watching: boolean,
): Promise<{ case_id: string; watching: boolean }> => {
  const row = await caseInScope(tx, actor, caseId);
  await tx.execute(
    watching
      ? sql`
        INSERT INTO moderation_case_watchers (case_id, admin_id)
        VALUES (${row.id}::uuid, ${actor.adminId}::uuid)
        ON CONFLICT (case_id, admin_id) DO NOTHING`
      : sql`
        DELETE FROM moderation_case_watchers
         WHERE case_id = ${row.id}::uuid AND admin_id = ${actor.adminId}::uuid`,
  );
  return { case_id: row.id, watching };
};

/** The admins watching a case, oldest watch first. */
export const listWatchers = async (tx: Tx, caseId: string): Promise<string[]> => {
  const rows = await tx.execute<{ admin_id: string }>(sql`
    SELECT admin_id::text AS admin_id FROM moderation_case_watchers
     WHERE case_id = ${caseId}::uuid
     ORDER BY created_at, admin_id`);
  return rows.map((row) => row.admin_id);
};

/**
 * The decide hook (P-0487's `CaseDecidedHook`): one bell row for each watcher but the decider,
 * in the decide transaction. The dedupe key holds the case, so a repeat leaves no second row.
 */
export const notifyWatchers = async (
  tx: Tx,
  event: { caseId: string; decision: string; actorId: string },
): Promise<string[]> => {
  const watchers = (await listWatchers(tx, event.caseId)).filter((id) => id !== event.actorId);
  if (watchers.length === 0) return [];
  const title = [...(translate('en', 'admin.safety.notification.watched_case_decided') as string)]
    .slice(0, TITLE_MAX)
    .join('');
  await tx.execute(sql`
    INSERT INTO admin_notifications (admin_id, type, priority, title, body, link, dedupe_key)
    VALUES ${sql.join(
      watchers.map(
        (adminId) => sql`(${adminId}::uuid, ${CASE_DECIDED_NOTIFICATION}, 2, ${title},
          ${event.decision}, ${ADMIN_NOTICE_LINKS.case(event.caseId)}, ${`case-decided:${event.caseId}`})`,
      ),
      sql`, `,
    )}
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`);
  return watchers;
};

/** What a verdict changed, for the audit row. */
export interface QaRecorded {
  caseId: string;
  followupCaseId: string | null;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

/**
 * Records a QA verdict on a decided case sampled for QA (rules of [ADM A14], v3.4 A26). Refused
 * with 409 `illegal_state` when the case is not decided, not sampled, already reviewed, or the
 * actor's own decision (`cause` `own_decision`: they claimed it or have a ledger row on it). A
 * disagreement opens one follow-up case of the same kind, subject and country, queued, one step
 * more urgent (capped at `CASE_PRIORITY.highest`), with the original's SLA span from now; its
 * source is the original case, so the follow-up is unique per case.
 */
export const recordQa = async (
  tx: Tx,
  actor: CaseActor,
  caseId: string,
  input: QaInput,
): Promise<QaRecorded> => {
  await caseInScope(tx, actor, caseId, { lock: true });
  const [row] = await tx.execute<{
    decided: boolean;
    sampled_for_qa: boolean;
    qa_verdict: string | null;
    own: boolean;
  }>(sql`
    SELECT c.decided_at IS NOT NULL AS decided, c.sampled_for_qa, c.qa_verdict,
           (c.claimed_by IS NOT DISTINCT FROM ${actor.adminId}::uuid
            OR EXISTS (SELECT 1 FROM moderation_actions a
                        WHERE a.case_id = c.id AND a.admin_id = ${actor.adminId}::uuid)) AS own
      FROM moderation_cases c
     WHERE c.id = ${caseId}::uuid`);
  if (!row!.decided || !row!.sampled_for_qa || row!.qa_verdict !== null) {
    throw new ProblemError('illegal_state', {
      detail: row!.qa_verdict
        ? 'This case already has a QA verdict.'
        : 'Only a decided case sampled for QA takes a verdict.',
    });
  }
  if (row!.own) {
    throw new ProblemError('illegal_state', {
      cause: 'own_decision',
      detail: 'A QA verdict comes from someone other than the one who decided the case.',
    });
  }
  let followupCaseId: string | null = null;
  if (input.verdict === 'disagree') {
    const [followup] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    priority, status, sla_due_at)
      SELECT kind, subject_user_id, 'moderation_cases', id, country,
             least(priority + 1, ${CASE_PRIORITY.highest}), 'queued',
             now() + greatest(sla_due_at - created_at, interval '0')
        FROM moderation_cases WHERE id = ${caseId}::uuid
      RETURNING id::text AS id`);
    followupCaseId = followup!.id;
  }
  await tx.execute(sql`
    UPDATE moderation_cases
       SET qa_verdict = ${input.verdict}, qa_by = ${actor.adminId}::uuid, qa_at = now(),
           qa_reason = ${input.qa_reason ?? null},
           qa_followup_case_id = ${followupCaseId}::uuid
     WHERE id = ${caseId}::uuid`);
  return {
    caseId,
    followupCaseId,
    before: { qa_verdict: null, qa_followup_case_id: null },
    after: {
      qa_verdict: input.verdict,
      qa_reason: input.qa_reason ?? null,
      qa_followup_case_id: followupCaseId,
    },
  };
};

/**
 * The PostgreSQL `CaseExtras`: watch, QA and the age check, each in an audited admin transaction.
 * A failed age check bans through `restrictions` (MOD-05's commands; 503 until they merge).
 */
export const createCaseExtras = (
  database: Database,
  restrictions: RestrictionPort = unavailableRestrictions,
  /** The object store for ID links; without it the document route answers 503. */
  storage?: Pick<ObjectStorage, 'presignDownload'>,
  /** Reads `storage.download_url_seconds` for an ID link (P-0993); the 300 s default without it. */
  linkSeconds?: () => Promise<number>,
): CaseExtras => ({
  // Every admin write is audited in its own transaction (MOD-01 rule 37), watching too.
  watch: (actor, caseId, watching) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const answer = await setWatch(tx, actor, caseId, watching);
      await audit({
        action: watching ? 'case.watch' : 'case.unwatch',
        targetType: 'moderation_case',
        targetId: caseId,
        after: { watching },
        plain: ['watching'],
      });
      return answer;
    }),

  qa: (actor, caseId, input) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const recorded = await recordQa(tx, actor, caseId, input);
      await audit({
        action: 'case.qa',
        targetType: 'moderation_case',
        targetId: caseId,
        before: recorded.before,
        after: recorded.after,
        plain: ['qa_verdict', 'qa_followup_case_id'],
      });
      return { followupCaseId: recorded.followupCaseId };
    }),

  requestAgeCheck: (actor, caseId, input) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { view, memberId } = await requestAgeCheck(tx, actor, caseId, input);
      await audit({
        action: 'case.decide',
        targetType: 'moderation_case',
        targetId: caseId,
        before: { status: 'claimed' },
        after: {
          status: 'awaiting_member',
          decision: 'request_age_check',
          age_check_id: view.id,
          subject_user_id: memberId,
          reason_code: input.reason_code,
        },
        plain: ['status', 'decision', 'age_check_id', 'reason_code'],
      });
      return view;
    }),

  decideAgeCheck: async (actor, ageCheckId, result) => {
    let afterCommit: (() => Promise<void>) | undefined;
    const answer = await withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const decided = await decideAgeCheck(tx, actor, ageCheckId, result, restrictions, audit);
      afterCommit = decided.afterCommit;
      await audit({
        action: 'age_check.decide',
        targetType: 'age_verification_request',
        targetId: ageCheckId,
        before: { status: 'open' },
        after: { status: result, case_id: decided.caseId, subject_user_id: decided.memberId },
        plain: ['status', 'case_id'],
      });
      return decided.answer;
    });
    // P-0681: the ban request is announced only once the decision has committed.
    await afterCommit?.();
    return answer;
  },

  openAgeCheckDocument: async (actor, ageCheckId) => {
    const seconds = linkSeconds ? await linkSeconds() : undefined;
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const link = await openAgeCheckDocument(tx, actor, ageCheckId, storage, seconds);
      await audit({
        action: 'age_check.document.view',
        targetType: 'age_verification_request',
        targetId: ageCheckId,
        revealed: ['document'],
      });
      return link;
    });
  },
});

/** P-0487's decide hook, wired in `index.ts`: the watchers' bell rows, in the decide transaction. */
export const watchersOnDecide: CaseDecidedHook = async (tx, event) => {
  await notifyWatchers(tx, event);
};
