import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import {
  allowIdle,
  enqueueNotification,
  idleAllowanceMs,
  STATEMENT_TIMEOUT_MS,
  type Database,
  type Tx,
} from '@1minitman/db';
import { moderationCases } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import { withAuditedAdminTx, type AuditFn, type Scope } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import {
  CASE_QUEUE_ORDER,
  caseQueueSort,
  claimCases,
  decideCases,
  escalateCases,
  releaseCases,
  type CaseRow,
} from '../../review-queue';
import { wordArray } from '../../review-queue/infrastructure/case-claims';
import type {
  CaseActor,
  CaseEffects,
  CaseOutcome,
  CaseStore,
  DecideOutcome,
  CaseDecidedHook,
  CaseDecideInput,
  CaseDetailView,
  CaseListItem,
  CaseListQuery,
  CasePage,
  CaseLadder,
  CaseReasonList,
  CaseView,
  RestrictionPort,
} from '../application/ports';
import { offLadder, readLadder, suggestLadderStep } from '../../safety-ladder';
import {
  caseReasonDecisions,
  caseVisible,
  CHARGEBACK_CASE,
  CHARGEBACK_SUGGESTION,
  isChargebackCase,
  isSafetyCaseKind,
  restrictionSourceOf,
  routeDecision,
  SAFETY_CASE_KINDS,
} from '../domain/cases';
import { heldAutomaticRestriction } from './restrictions';

// A14 cases in PostgreSQL (MOD-09-API-06, P-0487; plan §4.3 rules 13–15, 18–21; TRX-279). The
// claim, release, decide and escalate statements are the shared review queue's; this file adds
// A14's reads, its scope rule (rule 15) and its decisions. Every write is one admin transaction
// with its audit row; a decision made here also writes `moderation_actions` (append-only, rule 21).

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const a14Kinds = () => wordArray(SAFETY_CASE_KINDS);

/** One A14 case, locked when `lock`, as the shared `CaseRow`. */
export const caseRow = async (
  tx: Tx,
  caseId: string,
  lock: boolean,
): Promise<CaseRow | undefined> => {
  const [row] = await tx.execute<CaseRow>(sql`
    SELECT id, kind::text AS kind, status::text AS status, priority, country::text AS country,
           ${iso(sql`sla_due_at`)} AS sla_due_at, claimed_by, ${iso(sql`claimed_at`)} AS claimed_at,
           ${iso(sql`escalated_at`)} AS escalated_at
      FROM moderation_cases
     WHERE id = ${caseId}::uuid AND kind::text = ANY(${a14Kinds()})
     ${lock ? sql`FOR UPDATE` : sql``}`);
  return row;
};

/**
 * The case if it is an A14 case the actor may see (rule 15), else 404: another kind, another
 * country or queue, or another reviewer's claim seen through a queue scope. `lock` takes the row
 * for the transaction (writes). P-0490's watch, age-check and QA routes use this too, so the
 * module keeps one scope rule.
 */
export const caseInScope = async (
  tx: Tx,
  actor: CaseActor,
  caseId: string,
  options: { lock?: boolean } = {},
): Promise<CaseRow> => {
  const row = await caseRow(tx, caseId, options.lock ?? false);
  if (
    !row ||
    !caseVisible(
      actor.scopes,
      { kind: row.kind, status: row.status, country: row.country, claimedBy: row.claimed_by },
      actor.adminId,
    )
  ) {
    throw new ProblemError('not_found');
  }
  return row;
};

/** Rule 15 as SQL on `moderation_cases`, the same rule as `caseVisible`. No scope: nothing. */
export const caseScopeSql = (scopes: readonly Scope[], adminId: string): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    switch (scope.kind) {
      case 'global':
        return sql`true`;
      case 'country':
        if (scope.value) parts.push(sql`moderation_cases.country = ${scope.value}`);
        break;
      case 'queue':
        if (scope.value) {
          parts.push(sql`(moderation_cases.kind::text = ${scope.value}
            AND (moderation_cases.claimed_by IS NULL
                 OR moderation_cases.claimed_by = ${adminId}::uuid))`);
        }
        break;
      case 'own':
        parts.push(sql`moderation_cases.claimed_by = ${adminId}::uuid`);
        break;
      case 'city':
        break;
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

type ViewRow = {
  id: string;
  kind: string;
  status: CaseView['status'];
  priority: number;
  country: string | null;
  sla_due_at: string;
  overdue: boolean;
  subject_user_id: string | null;
  nickname: string | null;
  subject_country: string | null;
  erased: boolean;
  source_table: string;
  source_id: string;
  public_ref: string | null;
  reason_key: string | null;
  severity: number | null;
  dispute_id: string | null;
  provider_dispute_id: string | null;
  transaction_id: string | null;
  amount_usd_cents: number | null;
  dispute_status: string | null;
  dispute_closed_at: string | null;
  claimed_by: string | null;
  claimed_by_name: string | null;
  claimed_at: string | null;
  decision: CaseView['decision'];
  decided_at: string | null;
  escalated_at: string | null;
  pending_approval_id: string | null;
  created_at: string;
};

const VIEW_COLUMNS = sql`moderation_cases.id, moderation_cases.kind::text AS kind,
  moderation_cases.status::text AS status, moderation_cases.priority,
  moderation_cases.country::text AS country,
  ${iso(sql`moderation_cases.sla_due_at`)} AS sla_due_at,
  (moderation_cases.status IN ('queued', 'claimed')
   AND moderation_cases.sla_due_at < now()) AS overdue,
  moderation_cases.subject_user_id, p.nickname, u.country::text AS subject_country,
  COALESCE(u.deleted_at IS NOT NULL, false) AS erased,
  moderation_cases.source_table, moderation_cases.source_id,
  r.public_ref, r.reason_key, r.severity,
  d.id::text AS dispute_id, d.provider_dispute_id, d.transaction_id::text AS transaction_id,
  d.amount_usd_cents::int AS amount_usd_cents, d.status::text AS dispute_status,
  ${iso(sql`d.closed_at`)} AS dispute_closed_at,
  moderation_cases.claimed_by, a.display_name AS claimed_by_name,
  ${iso(sql`moderation_cases.claimed_at`)} AS claimed_at,
  moderation_cases.decision::text AS decision,
  ${iso(sql`moderation_cases.decided_at`)} AS decided_at,
  ${iso(sql`moderation_cases.escalated_at`)} AS escalated_at,
  moderation_cases.pending_approval_id,
  ${iso(sql`moderation_cases.created_at`)} AS created_at`;

const VIEW_JOINS = sql`
  LEFT JOIN users u ON u.id = moderation_cases.subject_user_id
  LEFT JOIN profiles p ON p.user_id = moderation_cases.subject_user_id
  LEFT JOIN admin_users a ON a.id = moderation_cases.claimed_by
  LEFT JOIN reports r
         ON moderation_cases.source_table = 'reports' AND r.id = moderation_cases.source_id
  LEFT JOIN report_reasons rr ON rr.key = r.reason_key
  LEFT JOIN disputes d
         ON moderation_cases.kind = ${CHARGEBACK_CASE.kind}::case_kind_t
        AND moderation_cases.source_table = ${CHARGEBACK_CASE.sourceTable}
        AND d.id = moderation_cases.source_id`;

const toView = (row: ViewRow): CaseView => ({
  id: row.id,
  kind: row.kind as CaseView['kind'],
  status: row.status,
  priority: row.priority,
  country: row.country,
  sla_due_at: row.sla_due_at,
  overdue: row.overdue,
  subject: {
    user_id: row.subject_user_id,
    nickname: row.nickname,
    country: row.subject_country,
    erased: row.erased,
  },
  source_table: row.source_table,
  source_id: row.source_id,
  report:
    row.public_ref && row.reason_key && row.severity !== null
      ? { public_ref: row.public_ref, reason_key: row.reason_key, severity: row.severity }
      : null,
  dispute:
    row.dispute_id &&
    row.provider_dispute_id !== null &&
    row.transaction_id &&
    row.amount_usd_cents !== null &&
    row.dispute_status
      ? {
          dispute_id: row.dispute_id,
          provider_dispute_id: row.provider_dispute_id,
          transaction_id: row.transaction_id,
          amount_usd_cents: row.amount_usd_cents,
          status: row.dispute_status as NonNullable<CaseView['dispute']>['status'],
          closed_at: row.dispute_closed_at,
        }
      : null,
  // Rule 23: a chargeback review case suggests the chargeback restriction, even once the
  // dispute row is gone; the moderator confirms it (sanction) or dismisses it.
  suggestion: isChargebackCase(row) ? CHARGEBACK_SUGGESTION : null,
  claimed_by:
    row.claimed_by && row.claimed_by_name
      ? { admin_id: row.claimed_by, display_name: row.claimed_by_name }
      : null,
  claimed_at: row.claimed_at,
  decision: row.decision,
  decided_at: row.decided_at,
  escalated_at: row.escalated_at,
  pending_approval_id: row.pending_approval_id,
  created_at: row.created_at,
});

/**
 * A row of the list (P-1043 (TRX-819); survey P-1040): the view without the subject's country and
 * the chargeback `dispute` block, which the queue never shows; the detail and the writes keep them.
 */
export const caseListItem = (row: ViewRow): CaseListItem => {
  const { subject, dispute: _dispute, ...rest } = toView(row);
  return {
    ...rest,
    subject: { user_id: subject.user_id, nickname: subject.nickname, erased: subject.erased },
  };
};

const viewOf = async (tx: Tx, caseId: string): Promise<CaseView> => {
  const [row] = await tx.execute<ViewRow>(sql`
    SELECT ${VIEW_COLUMNS} FROM moderation_cases ${VIEW_JOINS}
     WHERE moderation_cases.id = ${caseId}::uuid`);
  if (!row) throw new ProblemError('not_found');
  return toView(row);
};

/**
 * The /cases list. `priority:desc`, the default, is the full rule-13 order claim-next takes
 * (`CASE_QUEUE_ORDER`: priority, then SLA, then the id; P-1211, GAP-MOD04-26; it broke ties by
 * the id alone before, and a cursor from then is refused with a 422). `sla_due_at:asc` stays the
 * deadline order the console offers as "Soonest deadline".
 */
const caseList = defineKeysetList({
  list: 'admin.cases',
  sorts: {
    'priority:desc': caseQueueSort(moderationCases),
    'sla_due_at:asc': { column: moderationCases.slaDueAt, kind: 'timestamp', direction: 'asc' },
    'created_at:desc': {
      column: moderationCases.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: moderationCases.id,
});

const effectsOf = (row: CaseRow, view: CaseView, countsChanged: boolean): CaseEffects => ({
  queue: row.kind,
  country: row.country,
  caseId: row.id,
  status: view.status,
  claimedBy: view.claimed_by?.admin_id ?? null,
  countsChanged,
});

/** The case is the caller's own live claim; otherwise 409 (`already_claimed` or `illegal_state`). */
const requireOwnClaim = (row: CaseRow, adminId: string) => {
  if (row.status === 'claimed' && row.claimed_by === adminId) return;
  if (row.status === 'claimed') throw new ProblemError('already_claimed');
  throw new ProblemError('illegal_state', { detail: 'Claim the case before you decide it.' });
};

const notAllowed = (path: string, message: string): never => {
  throw new ProblemError('validation', { errors: [{ path, code: 'not_allowed', message }] });
};

/** The reason code is an active `sanction` reason [SQL `decision_reasons`]. */
const checkReason = async (tx: Tx, code: string) => {
  const [found] = await tx.execute<{ ok: boolean }>(sql`
    SELECT true AS ok FROM decision_reasons
     WHERE domain = 'sanction' AND code = ${code} AND is_active`);
  if (!found) notAllowed('reason_code', 'Unknown or inactive reason');
};

/**
 * A macro named by the decision is an active safety macro of the same decision (MOD-09-API-09c,
 * GAP-MOD09-76); the ledger keeps its id (`moderation_actions.macro_id`).
 */
const checkMacro = async (tx: Tx, macroId: string | undefined, decision: string) => {
  if (!macroId) return;
  const [found] = await tx.execute<{ ok: boolean }>(sql`
    SELECT true AS ok FROM admin_macros
     WHERE id = ${macroId}::uuid AND domain = 'safety' AND is_active
       AND decision = ${decision}::moderation_action_t`);
  if (!found) notAllowed('macro_id', 'Not an active safety macro of this decision');
};

type SourceRow = {
  subject_user_id: string | null;
  source_table: string;
  source_id: string;
};

export const sourceOf = async (tx: Tx, caseId: string): Promise<SourceRow> => {
  const [row] = await tx.execute<SourceRow>(sql`
    SELECT c.subject_user_id, c.source_table, c.source_id
      FROM moderation_cases c
     WHERE c.id = ${caseId}::uuid`);
  if (!row) throw new ProblemError('not_found');
  return row;
};

/** One append-only `moderation_actions` row for a decision made here (rule 21). */
const recordAction = (
  tx: Tx,
  actor: CaseActor,
  caseId: string,
  source: SourceRow,
  action: 'dismiss' | 'escalate',
  input: CaseDecideInput,
) =>
  tx.execute(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code, note, off_ladder_reason,
                                    macro_id)
    VALUES (${caseId}::uuid, 'admin', ${actor.adminId}::uuid, ${source.subject_user_id}::uuid,
            ${source.source_table}, ${source.source_id}::uuid, ${action}::moderation_action_t,
            ${input.reason_code}, ${input.note ?? null}, ${input.off_ladder_reason ?? null},
            ${input.macro_id ?? null}::uuid)`);

/** Rule 18: a report case's report follows the decision. */
export const resolveReport = async (
  tx: Tx,
  source: SourceRow,
  status: 'dismissed' | 'actioned',
  reasonCode: string,
) => {
  if (source.source_table !== 'reports') return;
  await tx.execute(sql`
    UPDATE reports SET status = ${status}::report_status_t, resolution_code = ${reasonCode},
                       resolved_at = now(), updated_at = now()
     WHERE id = ${source.source_id}::uuid
       AND status NOT IN ('actioned', 'dismissed', 'duplicate')`);
};

/**
 * Rule 18: N22 to the reporter of `reportId`, only when an action on the reported account applied
 * (coordinator, 14 Dec 2026): its copy says action was taken, so a dismissal never calls this
 * (GAP-MOD09-50). One per report (dedupe); a report without a reporter gets nothing. MOD-09-API-07
 * (P-0491) calls it when a report is resolved `actioned`.
 */
export const queueReportReviewedNotice = async (tx: Tx, reportId: string): Promise<void> => {
  const [report] = await tx.execute<{ reporter_id: string | null }>(sql`
    SELECT reporter_id FROM reports WHERE id = ${reportId}::uuid`);
  if (!report?.reporter_id) return;
  await enqueueNotification(tx, {
    templateCode: 'N22',
    recipient: { kind: 'member', userId: report.reporter_id },
    dedupeKey: `report:${reportId}`,
  });
  await tx.execute(sql`
    UPDATE reports SET reporter_notified_at = now() WHERE id = ${reportId}::uuid`);
};

/**
 * P-1007 (TRX-783): the member's moderation-action history on the A14 case and A16 appeal
 * details. The contract holds `history` to 50 (`.max(50)`), so that is the ceiling.
 */
export const CASE_HISTORY_SETTINGS = {
  'cases.history_items': { fallback: 50, min: 1, max: 50 },
} as const;

export interface CaseStoreDeps {
  database: Database;
  /** `cases.history_items`, read per detail (P-1007); else 50. */
  historyItems?: () => number;
  restrictions: RestrictionPort;
  /** The scopes an admin holds for a permission (`adminScopes`): none when not held. */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Inside the decide transaction; P-0490 wires the watchers' notices here. */
  onDecided?: CaseDecidedHook;
}

type AgeRow = {
  id: string;
  case_id: string | null;
  status: 'open' | 'passed' | 'failed' | 'expired';
  due_at: string | null;
  submitted_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
};

type QaRow = {
  auto_decided: boolean;
  sampled_for_qa: boolean;
  qa_verdict: 'agree' | 'disagree' | null;
  qa_reason: string | null;
  qa_by: string | null;
  qa_by_name: string | null;
  qa_at: string | null;
  qa_followup_case_id: string | null;
};

type HistoryRow = {
  id: string;
  action: NonNullable<CaseView['decision']>;
  reason_code: string;
  admin_id: string | null;
  display_name: string | null;
  expires_at: string | null;
  reverses_action_id: string | null;
  created_at: string;
};

const adminRef = (id: string | null, name: string | null) =>
  id && name ? { admin_id: id, display_name: name } : null;

export const postgresCaseStore = (deps: CaseStoreDeps): CaseStore => {
  const { database } = deps;

  const detailOf = async (tx: Tx, actor: CaseActor, caseId: string): Promise<CaseDetailView> => {
    await caseInScope(tx, actor, caseId);
    const view = await viewOf(tx, caseId);
    const [extra] = await tx.execute<QaRow>(sql`
      SELECT c.auto_decided, c.sampled_for_qa, c.qa_verdict, c.qa_reason, c.qa_by,
             q.display_name AS qa_by_name, ${iso(sql`c.qa_at`)} AS qa_at, c.qa_followup_case_id
        FROM moderation_cases c LEFT JOIN admin_users q ON q.id = c.qa_by
       WHERE c.id = ${caseId}::uuid`);
    const history = view.subject.user_id
      ? await tx.execute<HistoryRow>(sql`
          SELECT m.id, m.action::text AS action, m.reason_code, m.admin_id, a.display_name,
                 ${iso(sql`m.expires_at`)} AS expires_at, m.reverses_action_id,
                 ${iso(sql`m.created_at`)} AS created_at
            FROM moderation_actions m LEFT JOIN admin_users a ON a.id = m.admin_id
           WHERE m.target_user_id = ${view.subject.user_id}::uuid
           ORDER BY m.created_at DESC, m.id DESC
           LIMIT ${deps.historyItems?.() ?? CASE_HISTORY_SETTINGS['cases.history_items'].fallback}`)
      : [];
    const watchers = await tx.execute<{ admin_id: string; display_name: string }>(sql`
      SELECT w.admin_id, a.display_name FROM moderation_case_watchers w
        JOIN admin_users a ON a.id = w.admin_id
       WHERE w.case_id = ${caseId}::uuid ORDER BY w.created_at, w.admin_id`);
    const [age] = await tx.execute<AgeRow>(sql`
      SELECT v.id, v.case_id, v.status, ${iso(sql`v.due_at`)} AS due_at,
             ${iso(sql`v.submitted_at`)} AS submitted_at, ${iso(sql`v.decided_at`)} AS decided_at,
             v.decided_by, d.display_name AS decided_by_name
        FROM age_verification_requests v LEFT JOIN admin_users d ON d.id = v.decided_by
       WHERE v.case_id = ${caseId}::uuid ORDER BY v.created_at DESC LIMIT 1`);
    return {
      ...view,
      auto_decided: extra?.auto_decided ?? false,
      sampled_for_qa: extra?.sampled_for_qa ?? false,
      qa:
        extra?.qa_verdict && extra.qa_at
          ? {
              verdict: extra.qa_verdict,
              reason: extra.qa_reason,
              by: adminRef(extra.qa_by, extra.qa_by_name),
              at: extra.qa_at,
              followup_case_id: extra.qa_followup_case_id,
            }
          : null,
      history: history.map((h) => ({
        id: h.id,
        action: h.action,
        reason_code: h.reason_code,
        admin: adminRef(h.admin_id, h.display_name),
        expires_at: h.expires_at,
        reverses_action_id: h.reverses_action_id,
        created_at: h.created_at,
      })),
      watchers: watchers.map((w) => ({ admin_id: w.admin_id, display_name: w.display_name })),
      watching: watchers.some((w) => w.admin_id === actor.adminId),
      age_check: age
        ? {
            id: age.id,
            case_id: age.case_id,
            status: age.status,
            due_at: age.due_at,
            submitted_at: age.submitted_at,
            decided_at: age.decided_at,
            decided_by: adminRef(age.decided_by, age.decided_by_name),
          }
        : null,
    };
  };

  /** Claims `row` for the actor, or 409 when someone else holds it inside the timeout. */
  const claimRow = async (
    tx: Tx,
    actor: CaseActor,
    row: CaseRow,
    timeoutMinutes: number,
    audit: AuditFn,
  ): Promise<CaseOutcome> => {
    if (row.status !== 'queued' && row.status !== 'claimed') {
      throw new ProblemError('illegal_state', { detail: 'This case is not open for review.' });
    }
    const taken = await claimCases(tx, [row.id], actor.adminId, timeoutMinutes);
    if (taken.length === 0) throw new ProblemError('already_claimed');
    await audit({
      action: 'case.claim',
      targetType: 'moderation_case',
      targetId: row.id,
      before: { status: row.status, claimed_by: row.claimed_by },
      after: { status: 'claimed', claimed_by: actor.adminId },
      plain: ['status', 'claimed_by'],
    });
    const view = await viewOf(tx, row.id);
    return { case: view, effects: effectsOf(row, view, row.status === 'queued') };
  };

  return {
    async list(actor: CaseActor, query: CaseListQuery): Promise<CasePage> {
      const page = caseList.plan(query);
      const claimed =
        query.claimed_by === 'me'
          ? sql`AND moderation_cases.claimed_by = ${actor.adminId}::uuid`
          : query.claimed_by === 'unclaimed'
            ? sql`AND moderation_cases.claimed_by IS NULL`
            : sql``;
      const overdue =
        query.overdue === undefined
          ? sql``
          : sql`AND (moderation_cases.status IN ('queued', 'claimed')
                     AND moderation_cases.sla_due_at < now()) = ${query.overdue}`;
      const humanWithin1h =
        query.human_within_1h === undefined
          ? sql``
          : sql`AND COALESCE(rr.human_within_1h, false) = ${query.human_within_1h}`;
      const rows = await database.db.execute<ViewRow & { cursor_key: string }>(sql`
        SELECT ${VIEW_COLUMNS}, ${page.key} AS cursor_key
          FROM moderation_cases ${VIEW_JOINS}
         WHERE moderation_cases.kind::text = ANY(${a14Kinds()})
           AND ${caseScopeSql(actor.scopes, actor.adminId)}
           ${query.kind ? sql`AND moderation_cases.kind::text = ${query.kind}` : sql``}
           ${query.status ? sql`AND moderation_cases.status::text = ${query.status}` : sql``}
           ${query.priority ? sql`AND moderation_cases.priority = ${query.priority}` : sql``}
           ${query.country ? sql`AND moderation_cases.country = ${query.country}` : sql``}
           ${claimed}
           ${overdue}
           ${query.reason_key ? sql`AND r.reason_key = ${query.reason_key}` : sql``}
           ${query.context ? sql`AND r.context::text = ${query.context}` : sql``}
           ${humanWithin1h}
           ${page.where ? sql`AND ${page.where}` : sql``}
         ORDER BY ${sql.join(page.orderBy, sql`, `)}
         LIMIT ${page.fetch}`);
      return page.toResponse([...rows], caseListItem);
    },

    /** Rule 15 404s; opening a case with a subject writes `member.view` [ADM §1.3]. */
    // P-0807 (TRX-582): the reasons A14's decide panel offers. No personal data; not audited.
    async reasons(): Promise<CaseReasonList> {
      const rows = await database.db.execute<{
        code: string;
        category: CaseReasonList['items'][number]['category'];
        label_key: string;
        member_message_key: string | null;
        is_permanent: boolean;
      }>(sql`
        SELECT code, category, label_key, member_message_key, is_permanent FROM decision_reasons
         WHERE domain = 'sanction' AND is_active
         ORDER BY sort, code`);
      return {
        items: rows.map((row) => ({ ...row, allowed_actions: caseReasonDecisions(row) })),
      };
    },

    // P-1200 (TRX-974, GAP-MOD09-89): the ladder's suggestion for the case's member, per reason
    // of `reasons()`, from `suggestLadderStep`: the function `decide` checks a sanction against
    // (rule 26), so the panel and the decision cannot disagree. Rule 15 scope; no claim needed.
    // A plain read, not audited (as A11's sanction options, P-0695).
    async ladder(actor: CaseActor, caseId: string): Promise<CaseLadder> {
      return database.db.transaction(async (tx) => {
        await caseInScope(tx, actor, caseId);
        const { version } = await readLadder(tx);
        const memberId = (await sourceOf(tx, caseId)).subject_user_id;
        if (!memberId) return { ladder_version: version, items: [] };
        const rows = await tx.execute<{
          code: string;
          category: CaseLadder['items'][number]['category'];
        }>(sql`
          SELECT code, category FROM decision_reasons
           WHERE domain = 'sanction' AND is_active
           ORDER BY sort, code`);
        const items: CaseLadder['items'] = [];
        for (const row of rows) {
          const suggestion = await suggestLadderStep(tx, memberId, row.code);
          items.push({
            reason_code: row.code,
            category: row.category,
            suggestion: suggestion ? { step: suggestion.step, prior: suggestion.prior } : null,
          });
        }
        return { ladder_version: version, items };
      });
    },

    async detail(actor: CaseActor, caseId: string): Promise<CaseDetailView> {
      // Reads only: the plain admin pool, as A13's reads; every write and the `member.view` read
      // run in `withAuditedAdminTx` (MOD-01 rule 37).
      const subject = await database.db.transaction(async (tx) => {
        await caseInScope(tx, actor, caseId);
        return (await sourceOf(tx, caseId)).subject_user_id;
      });
      if (!subject) return database.db.transaction((tx) => detailOf(tx, actor, caseId));
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const detail = await detailOf(tx, actor, caseId);
        await recordMemberView(audit, subject);
        return detail;
      });
    },

    /**
     * Rule 13: the first queued case of the kind in queue order (priority, then SLA), within the
     * actor's scope; a row another transaction holds is skipped, so two reviewers never get the
     * same case. None left, or not an A14 kind: 404.
     */
    claimNext(actor: CaseActor, kind: string, timeoutMinutes: number): Promise<CaseOutcome> {
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        if (!isSafetyCaseKind(kind)) throw new ProblemError('not_found');
        const [next] = await tx.execute<{ id: string }>(sql`
          SELECT id FROM moderation_cases
           WHERE kind::text = ${kind} AND status = 'queued'
             AND ${caseScopeSql(actor.scopes, actor.adminId)}
           ORDER BY ${CASE_QUEUE_ORDER}
           LIMIT 1
           FOR UPDATE SKIP LOCKED`);
        if (!next) throw new ProblemError('not_found');
        const row = await caseInScope(tx, actor, next.id, { lock: true });
        return claimRow(tx, actor, row, timeoutMinutes, audit);
      });
    },

    /** Rule 14: a claim idle past the timeout may be taken; a live one is 409. */
    claim(actor: CaseActor, caseId: string, timeoutMinutes: number): Promise<CaseOutcome> {
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await caseInScope(tx, actor, caseId, { lock: true });
        return claimRow(tx, actor, row, timeoutMinutes, audit);
      });
    },

    release(actor: CaseActor, caseId: string): Promise<CaseOutcome> {
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await caseInScope(tx, actor, caseId, { lock: true });
        if (row.status !== 'claimed') {
          throw new ProblemError('illegal_state', { detail: 'This case is not claimed.' });
        }
        if (row.claimed_by !== actor.adminId) throw new ProblemError('already_claimed');
        await releaseCases(tx, [row.id], actor.adminId);
        await audit({
          action: 'case.release',
          targetType: 'moderation_case',
          targetId: row.id,
          before: { status: 'claimed', claimed_by: actor.adminId },
          after: { status: 'queued', claimed_by: null },
          plain: ['status', 'claimed_by'],
        });
        const view = await viewOf(tx, row.id);
        return { case: view, effects: effectsOf(row, view, true) };
      });
    },

    /**
     * Claims the case for `adminId`, who must be active and hold `cases.claim` with a scope that
     * covers it (422 otherwise), and tells them on the bell (`case.assigned`).
     */
    assign(actor: CaseActor, caseId: string, adminId: string): Promise<CaseOutcome> {
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await caseInScope(tx, actor, caseId, { lock: true });
        if (row.status !== 'queued' && row.status !== 'claimed') {
          throw new ProblemError('illegal_state', { detail: 'This case is not open for review.' });
        }
        const [target] = await tx.execute<{ status: string }>(sql`
          SELECT status::text AS status FROM admin_users WHERE id = ${adminId}::uuid`);
        // P-1390: the scopes are read on another connection of the admin pool while this
        // transaction waits; P-1396 reads them before it opens.
        await allowIdle(tx, idleAllowanceMs(STATEMENT_TIMEOUT_MS.admin), 'scopes read on the pool');
        const scopes =
          target?.status === 'active' ? await deps.scopesOf(adminId, 'cases.claim') : [];
        const covered = caseVisible(
          scopes,
          { kind: row.kind, status: 'claimed', country: row.country, claimedBy: adminId },
          adminId,
        );
        if (!covered) notAllowed('admin_id', 'This admin cannot work this case');
        await tx.execute(sql`
          UPDATE moderation_cases
             SET status = 'claimed', claimed_by = ${adminId}::uuid, claimed_at = now(),
                 assigned_by = ${actor.adminId}::uuid
           WHERE id = ${row.id}::uuid`);
        await tx.execute(sql`
          INSERT INTO admin_notifications (admin_id, type, title, link, dedupe_key)
          VALUES (${adminId}::uuid, 'case.assigned', 'A case was assigned to you',
                  ${ADMIN_NOTICE_LINKS.case(row.id)}, ${`case.assigned:${row.id}:${adminId}`})`);
        await audit({
          action: 'case.assign',
          targetType: 'moderation_case',
          targetId: row.id,
          before: { status: row.status, claimed_by: row.claimed_by },
          after: { status: 'claimed', claimed_by: adminId },
          plain: ['status', 'claimed_by'],
        });
        const view = await viewOf(tx, row.id);
        return { case: view, effects: effectsOf(row, view, row.status === 'queued') };
      });
    },

    /**
     * Rules 18–21. The caller's own claim only. Dismiss closes the case here, escalate returns it
     * at the top priority; a sanction runs through MOD-05's command in this transaction (a ban
     * waits for its second admin and the case stays claimed); the rest are refused
     * (GAP-MOD09-41).
     */
    async decide(actor: CaseActor, caseId: string, input: CaseDecideInput): Promise<DecideOutcome> {
      const route = routeDecision(input.decision);
      if (route.kind === 'not_allowed') {
        return Promise.reject(
          new ProblemError('validation', {
            errors: [
              {
                path: 'decision',
                code: 'not_allowed',
                message: 'This decision is not available for a case yet',
              },
            ],
          }),
        );
      }
      // P-0650: a sanction's follow-ups wait for this transaction's commit.
      let afterCommit: (() => Promise<void>) | undefined;
      const answer = await withAuditedAdminTx<DecideOutcome>(
        database,
        actor.context,
        async (tx, audit) => {
          const row = await caseInScope(tx, actor, caseId, { lock: true });
          requireOwnClaim(row, actor.adminId);
          await checkReason(tx, input.reason_code);
          await checkMacro(tx, input.macro_id, input.decision);
          const source = await sourceOf(tx, caseId);
          const auditDecision = (after: Record<string, unknown>) =>
            audit({
              action: 'case.decide',
              targetType: 'moderation_case',
              targetId: row.id,
              before: { status: row.status },
              after: { decision: input.decision, reason_code: input.reason_code, ...after },
              plain: ['decision', 'reason_code', ...Object.keys(after)],
            });
          const decided = async (): Promise<DecideOutcome> => {
            await deps.onDecided?.(tx, {
              caseId: row.id,
              decision: input.decision,
              actorId: actor.adminId,
            });
            const view = await viewOf(tx, row.id);
            return { kind: 'decided', case: view, effects: effectsOf(row, view, true) };
          };

          switch (route.kind) {
            case 'close': {
              // P-0680 (TRX-460): a dismissal finds the automatic restriction wrong and lifts it.
              if (await heldAutomaticRestriction(tx, row.id)) {
                if (!deps.restrictions.releaseAutomatic) {
                  throw new ProblemError(
                    'dependency_unavailable',
                    {
                      detail:
                        'This case holds an automatic restriction that cannot be lifted here yet.',
                    },
                    { expected: true },
                  );
                }
                const released = await deps.restrictions.releaseAutomatic(
                  tx,
                  actor,
                  { caseId: row.id, ...(input.note !== undefined ? { note: input.note } : {}) },
                  audit,
                );
                afterCommit = released.afterCommit;
              }
              await decideCases(tx, [row.id], route.action);
              await recordAction(tx, actor, row.id, source, route.action, input);
              await resolveReport(tx, source, 'dismissed', input.reason_code);
              await auditDecision({ status: 'decided' });
              return decided();
            }
            case 'escalate':
              await escalateCases(tx, [row.id]);
              await recordAction(tx, actor, row.id, source, 'escalate', input);
              await auditDecision({ status: 'queued' });
              return decided();
            case 'sanction': {
              const memberId = source.subject_user_id;
              if (!memberId) return notAllowed('decision', 'This case has no member to act on');
              if (!input.member_message_key) {
                throw new ProblemError('validation', {
                  errors: [
                    {
                      path: 'member_message_key',
                      code: 'required',
                      message: 'Required when the decision affects the member',
                    },
                  ],
                });
              }
              // Rule 26: the decision is checked against the ladder's suggestion for this member
              // and reason; leaving it (another action or duration) needs a reason.
              if (
                input.ladder_version !== undefined &&
                input.ladder_version !== (await readLadder(tx)).version
              ) {
                throw new ProblemError('illegal_state', {
                  detail: 'The sanctions ladder changed. Reload the case and decide again.',
                });
              }
              const suggestion = await suggestLadderStep(tx, memberId, input.reason_code);
              const leaves =
                suggestion !== null &&
                offLadder(suggestion, {
                  action: route.action,
                  ...(input.duration_hours !== undefined
                    ? { durationHours: input.duration_hours }
                    : {}),
                });
              if (leaves && !input.off_ladder_reason) {
                throw new ProblemError('validation', {
                  errors: [
                    {
                      path: 'off_ladder_reason',
                      code: 'required',
                      message: `The ladder suggests ${suggestion.step.action}${
                        suggestion.step.duration_hours
                          ? ` for ${suggestion.step.duration_hours} hours`
                          : ''
                      }; give a reason to decide otherwise`,
                    },
                  ],
                });
              }
              const result = await deps.restrictions.apply(
                tx,
                actor,
                {
                  caseId: row.id,
                  memberId,
                  action: route.action,
                  reasonCode: input.reason_code,
                  memberMessageKey: input.member_message_key,
                  ...(input.duration_hours !== undefined
                    ? { durationHours: input.duration_hours }
                    : {}),
                  ...(input.scope ? { scope: input.scope } : {}),
                  ...(input.note !== undefined ? { note: input.note } : {}),
                  ...(suggestion ? { ladderSuggestion: suggestion } : {}),
                  ...(leaves && input.off_ladder_reason
                    ? { offLadderReason: input.off_ladder_reason }
                    : {}),
                  // MOD-10 rule 23 (P-0870): the confirmed chargeback suggestion.
                  ...(restrictionSourceOf({ kind: row.kind, source_table: source.source_table }) ===
                  'chargeback'
                    ? { restrictionSource: 'chargeback' as const }
                    : {}),
                },
                audit,
              );
              afterCommit = result.afterCommit;
              if (result.kind === 'pending_approval') {
                // Rule 20: the case stays claimed until the approval runs.
                await tx.execute(sql`
                UPDATE moderation_cases SET pending_approval_id = ${result.approvalId}::uuid
                 WHERE id = ${row.id}::uuid`);
                await auditDecision({ status: 'claimed', pending_approval_id: result.approvalId });
                const view = await viewOf(tx, row.id);
                return {
                  kind: 'pending_approval',
                  approvalId: result.approvalId,
                  expiresAt: result.expiresAt,
                  effects: effectsOf(row, view, false),
                };
              }
              await decideCases(tx, [row.id], route.action);
              await resolveReport(tx, source, 'actioned', input.reason_code);
              if (source.source_table === 'reports') {
                await queueReportReviewedNotice(tx, source.source_id);
              }
              await auditDecision({
                status: 'decided',
                action_id: result.actionId,
                ladder_step: suggestion?.step.action ?? null,
                off_ladder: leaves,
              });
              return decided();
            }
          }
        },
      );
      await afterCommit?.();
      return answer;
    },
  };
};

/** A04's count of this queue (P-0893): open and overdue, as its list counts them, in scope. */
export const caseQueueCounts = async (
  database: Database,
  actor: { adminId: string; scopes: readonly Scope[] },
): Promise<{ open: number; overdue: number }> => {
  const [row] = await database.db.execute<{ open: number; overdue: number }>(sql`
    SELECT count(*)::int AS open,
           (count(*) FILTER (WHERE moderation_cases.sla_due_at < now()))::int AS overdue
      FROM moderation_cases
     WHERE moderation_cases.kind::text = ANY(${a14Kinds()})
       AND moderation_cases.status IN ('queued', 'claimed')
       AND ${caseScopeSql(actor.scopes, actor.adminId)}`);
  return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
};
