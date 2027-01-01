import {
  allowIdle,
  idleAllowanceMs,
  STATEMENT_TIMEOUT_MS,
  type Database,
  type Tx,
} from '@1minitman/db';
import { REDIS_SETTINGS } from '../../../platform/redis-timeouts';
import { reports } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import { withAuditedAdminTx, type Scope } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import { wordArray } from '../../review-queue/infrastructure/case-claims';
import { queueReportReviewedNotice } from '../../safety-cases';
import { signEvidenceOriginal, type VariantSigner } from '../../member-profile';
import { linkHeaders } from '../../../platform/storage/link-headers';
import {
  clampDownloadSeconds,
  DEFAULT_DOWNLOAD_URL_SECONDS,
  type ObjectStorage,
} from '../../../platform/storage/port';
import type { RemoteConfigReader } from '../../platform-config';
import type {
  ReportActor,
  ReportEvidenceView,
  ReportListItem,
  ReportView,
  SafetyReports,
} from '../application/ports';
import {
  APPLIED_ACTIONS,
  duplicateRefusal,
  EVIDENCE_READ,
  idleMinutes,
  isOpenReport,
  OPEN_REPORT_STATUSES,
  REPORT_CASE_KIND,
  reportVisible,
  snapshotCall,
  snapshotMessages,
  snapshotProfile,
} from '../domain/reports';

// A14 reports in PostgreSQL (MOD-09-API-07, P-0491; plan §4.3 rules 15–18; TRX-283). Every write
// and every evidence open is one admin transaction with its audit row (`withAuditedAdminTx`):
// nothing changes, and no evidence leaves, without its row. Evidence is read from
// `report_evidence` alone (rule 16); no statement here reads `messages`.

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The open statuses as one text[] parameter. */
const OPEN = wordArray(OPEN_REPORT_STATUSES);

const reportList = defineKeysetList({
  list: 'admin.reports',
  sorts: {
    'created_at:desc': { column: reports.createdAt, kind: 'timestamp', direction: 'desc' },
    'sla_due_at:asc': { column: reports.slaDueAt, kind: 'timestamp', direction: 'asc' },
    'severity:desc': { column: reports.severity, kind: 'integer', direction: 'desc' },
  },
  id: reports.id,
});

/** One report row as read, with what scope and concurrency need. */
type ReportRow = {
  id: string;
  public_ref: string;
  subject_type: string;
  subject_id: string | null;
  reporter_id: string | null;
  reporter_nickname: string | null;
  reporter_country: string | null;
  reporter_erased: boolean | null;
  reported_user_id: string | null;
  reported_nickname: string | null;
  reported_country: string | null;
  reported_erased: boolean | null;
  context: string;
  reason_key: string;
  human_within_1h: boolean | null;
  details: string | null;
  include_messages: boolean;
  also_blocked: boolean;
  status: string;
  severity: number;
  sla_due_at: string;
  overdue: boolean;
  case_id: string | null;
  duplicate_of: string | null;
  resolution_code: string | null;
  resolved_at: string | null;
  reporter_notified_at: string | null;
  evidence_count: number;
  created_at: string;
  updated_at: string;
  case_status: string | null;
  case_claimed_by: string | null;
  scope_country: string | null;
};

const REPORT_COLUMNS = sql`
  reports.id, reports.public_ref, reports.subject_type::text AS subject_type, reports.subject_id,
  reports.reporter_id, rp.nickname AS reporter_nickname, ru.country::text AS reporter_country,
  (ru.status = 'deleted' OR ru.deleted_at IS NOT NULL) AS reporter_erased,
  reports.reported_user_id, dp.nickname AS reported_nickname, du.country::text AS reported_country,
  (du.status = 'deleted' OR du.deleted_at IS NOT NULL) AS reported_erased,
  reports.context::text AS context, reports.reason_key, rr.human_within_1h, reports.details,
  reports.include_messages, reports.also_blocked, reports.status::text AS status, reports.severity,
  ${iso(sql`reports.sla_due_at`)} AS sla_due_at,
  (reports.status::text = ANY(${OPEN}) AND reports.sla_due_at < now()) AS overdue,
  reports.case_id, reports.duplicate_of, reports.resolution_code,
  ${iso(sql`reports.resolved_at`)} AS resolved_at,
  ${iso(sql`reports.reporter_notified_at`)} AS reporter_notified_at,
  (SELECT count(*) FROM report_evidence e WHERE e.report_id = reports.id)::int AS evidence_count,
  ${iso(sql`reports.created_at`)} AS created_at, ${iso(sql`reports.updated_at`)} AS updated_at,
  c.status::text AS case_status, c.claimed_by AS case_claimed_by,
  COALESCE(c.country, du.country)::text AS scope_country`;

const REPORT_FROM = sql`
  FROM reports
  LEFT JOIN report_reasons rr ON rr.key = reports.reason_key
  LEFT JOIN users ru ON ru.id = reports.reporter_id
  LEFT JOIN profiles rp ON rp.user_id = reports.reporter_id
  LEFT JOIN users du ON du.id = reports.reported_user_id
  LEFT JOIN profiles dp ON dp.user_id = reports.reported_user_id
  LEFT JOIN moderation_cases c ON c.id = reports.case_id`;

/**
 * The scope rule of `reportVisible` as SQL, for lists: global; the case's country (else the
 * reported member's); the `report` queue's unclaimed cases and the admin's own claims; `own` for
 * the admin's claims; no city.
 */
/**
 * The evidence viewer's order (A14 "ordered list"; P-0558): the time each item was frozen, then a
 * fixed rank by kind, then id. Items of one report are often frozen in one statement and share
 * `created_at`, and `id` (uuid v7) is random within a millisecond, so without the rank the order
 * of equal times changed between runs. The rank reads as the case does: what was said (the chat,
 * then the group chat), the call, the profile, then images and other media.
 */
const EVIDENCE_KIND_RANK = sql`CASE e.kind WHEN 'message_snapshot' THEN 1
  WHEN 'group_message_snapshot' THEN 2 WHEN 'call_metadata' THEN 3 WHEN 'profile_snapshot' THEN 4
  WHEN 'screenshot' THEN 5 WHEN 'media' THEN 6 ELSE 7 END`;

export const reportScopeSql = (scopes: readonly Scope[], adminId: string): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    switch (scope.kind) {
      case 'global':
        return sql`true`;
      case 'country':
        if (scope.value) parts.push(sql`COALESCE(c.country, du.country) = ${scope.value}`);
        break;
      case 'queue':
        if (scope.value === REPORT_CASE_KIND) {
          parts.push(sql`(c.claimed_by IS NULL OR c.claimed_by = ${adminId}::uuid)`);
        }
        break;
      case 'own':
        parts.push(sql`c.claimed_by = ${adminId}::uuid`);
        break;
      case 'city':
        break;
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

const memberRef = (
  id: string | null,
  nickname: string | null,
  country: string | null,
  erased: boolean | null,
) =>
  id === null
    ? null
    : { user_id: id, nickname: erased ? null : nickname, country, erased: erased === true };

/**
 * A row of the list: no reporter and no `details` (P-1042 (TRX-818); P-1040 F1, MOD-09 rule 1).
 * The reporter's identity and their free text are shown only by the detail, whose open is audited
 * (`member.view`), so a `reports.read` holder never gets them in bulk.
 */
export const reportListItem = (row: ReportRow): ReportListItem => ({
  id: row.id,
  public_ref: row.public_ref,
  subject_type: row.subject_type as ReportView['subject_type'],
  subject_id: row.subject_id,
  reported: memberRef(
    row.reported_user_id,
    row.reported_nickname,
    row.reported_country,
    row.reported_erased,
  ),
  context: row.context as ReportView['context'],
  reason_key: row.reason_key,
  human_within_1h: row.human_within_1h === true,
  include_messages: row.include_messages,
  also_blocked: row.also_blocked,
  status: row.status as ReportView['status'],
  severity: row.severity,
  sla_due_at: row.sla_due_at,
  overdue: row.overdue,
  case_id: row.case_id,
  duplicate_of: row.duplicate_of,
  resolution_code: row.resolution_code,
  resolved_at: row.resolved_at,
  reporter_notified_at: row.reporter_notified_at,
  evidence_count: row.evidence_count,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

/** The report as the detail and the writes show it: the list's row, the reporter and `details`. */
export const reportView = (row: ReportRow): ReportView => ({
  ...reportListItem(row),
  reporter: memberRef(
    row.reporter_id,
    row.reporter_nickname,
    row.reporter_country,
    row.reporter_erased,
  ),
  details: row.details,
});

/** The report if the actor may see it (rule 15), else 404; `lock` takes the row (writes). */
const reportInScope = async (
  tx: Tx,
  actor: ReportActor,
  reportId: string,
  lock = false,
): Promise<ReportRow> => {
  const [row] = await tx.execute<ReportRow>(sql`
    SELECT ${REPORT_COLUMNS} ${REPORT_FROM}
     WHERE reports.id = ${reportId}::uuid
     ${lock ? sql`FOR UPDATE OF reports` : sql``}`);
  if (
    !row ||
    !reportVisible(
      actor.scopes,
      { country: row.scope_country, caseStatus: row.case_status, claimedBy: row.case_claimed_by },
      actor.adminId,
    )
  ) {
    throw new ProblemError('not_found');
  }
  return row;
};

const illegal = (detail: string) => new ProblemError('illegal_state', { detail });

/**
 * Closes the report's case when it is still open. A case another reviewer has claimed stays theirs:
 * 409, nothing changed.
 */
const closeOpenCase = async (tx: Tx, actor: ReportActor, row: ReportRow): Promise<boolean> => {
  if (!row.case_id || !row.case_status) return false;
  if (!['queued', 'claimed', 'awaiting_member'].includes(row.case_status)) return false;
  if (row.case_claimed_by !== null && row.case_claimed_by !== actor.adminId) {
    throw illegal('Another reviewer has claimed this report’s case.');
  }
  await tx.execute(sql`
    UPDATE moderation_cases SET status = 'closed', claimed_by = NULL, claimed_at = NULL,
           updated_at = now()
     WHERE id = ${row.case_id}::uuid`);
  return true;
};

export interface ReportStoreDeps {
  database: Database;
  config: Pick<RemoteConfigReader, 'getOr'>;
  /** P-0407's signer for processed renditions; absent (no storage), media items carry no URL. */
  signer?: VariantSigner;
  /**
   * The object store for screenshots (P-0760, TRX-537): kind `evidence`, which `media.process`
   * cleans into `originals` with no renditions, so they are signed there; and for every frozen
   * copy (P-1063), also in `originals`. The evidence token's store (main.ts). Absent: no URL.
   */
  storage?: Pick<ObjectStorage, 'presignDownload'>;
}

export const postgresSafetyReports = (deps: ReportStoreDeps): SafetyReports => ({
  async list(actor, query) {
    const page = reportList.plan(query);
    const rows = await deps.database.db.execute<ReportRow & { cursor_key: string }>(sql`
      SELECT ${REPORT_COLUMNS}, ${page.key} AS cursor_key ${REPORT_FROM}
       WHERE ${reportScopeSql(actor.scopes, actor.adminId)}
         ${query.public_ref ? sql`AND reports.public_ref = ${query.public_ref}` : sql``}
         ${query.status ? sql`AND reports.status::text = ${query.status}` : sql``}
         ${query.reason_key ? sql`AND reports.reason_key = ${query.reason_key}` : sql``}
         ${query.context ? sql`AND reports.context::text = ${query.context}` : sql``}
         ${query.severity === undefined ? sql`` : sql`AND reports.severity = ${query.severity}`}
         ${query.country ? sql`AND COALESCE(c.country, du.country) = ${query.country}` : sql``}
         ${
           query.overdue === undefined
             ? sql``
             : query.overdue
               ? sql`AND reports.status::text = ANY(${OPEN}) AND reports.sla_due_at < now()`
               : sql`AND NOT (reports.status::text = ANY(${OPEN}) AND reports.sla_due_at < now())`
         }
         ${query.reported_user_id ? sql`AND reports.reported_user_id = ${query.reported_user_id}::uuid` : sql``}
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)}
       LIMIT ${page.fetch}`);
    return page.toResponse([...rows], reportListItem);
  },

  async get(actor, reportId) {
    // P-1042 (TRX-818; P-1040 R1, STD-11 THR-55): the detail shows the reporter, the reported
    // member and the reporter's own words, so each open writes one `member.view` row per member
    // shown, in the read's transaction, as the case detail does (rule 16 still audits the
    // evidence on its own). A report naming no member writes none.
    return withAuditedAdminTx(deps.database, actor.context, async (tx, audit) => {
      const row = await reportInScope(tx, actor, reportId);
      for (const member of new Set([row.reporter_id, row.reported_user_id])) {
        if (member) await recordMemberView(audit, member);
      }
      return { report: reportView(row), version: row.updated_at };
    });
  },

  async triage(actor, reportId, input, expected) {
    if (
      input.severity === undefined &&
      input.status === undefined &&
      input.priority === undefined
    ) {
      throw new ProblemError('validation', {
        errors: [{ path: 'severity', code: 'required', message: 'Nothing to change' }],
      });
    }
    return withAuditedAdminTx(deps.database, actor.context, async (tx, audit) => {
      const row = await reportInScope(tx, actor, reportId, true);
      if (row.updated_at !== expected) {
        throw new ProblemError('precondition_failed', {
          detail: 'The report changed since it was read.',
        });
      }
      if (!isOpenReport(row.status)) throw illegal('A resolved report cannot be triaged.');
      await tx.execute(sql`
        UPDATE reports
           SET severity = ${input.severity ?? row.severity},
               status = ${input.status ?? row.status}::report_status_t, updated_at = now()
         WHERE id = ${reportId}::uuid`);
      let casePriority: number | undefined;
      if (input.priority !== undefined && row.case_id) {
        await tx.execute(sql`
          UPDATE moderation_cases SET priority = ${input.priority}, updated_at = now()
           WHERE id = ${row.case_id}::uuid`);
        casePriority = input.priority;
      }
      const after = await reportInScope(tx, actor, reportId);
      await audit({
        action: 'report.triage',
        targetType: 'report',
        targetId: reportId,
        before: { severity: row.severity, status: row.status },
        after: {
          severity: after.severity,
          status: after.status,
          ...(casePriority === undefined ? {} : { case_priority: casePriority }),
        },
        plain: ['severity', 'status', 'case_priority'],
      });
      return { report: reportView(after), version: after.updated_at };
    });
  },

  async resolve(actor, reportId, input) {
    return withAuditedAdminTx(deps.database, actor.context, async (tx, audit) => {
      const row = await reportInScope(tx, actor, reportId, true);
      if (!isOpenReport(row.status)) throw illegal('This report is already resolved.');
      const [code] = await tx.execute<{ ok: boolean }>(sql`
        SELECT true AS ok FROM decision_reasons
         WHERE domain = 'sanction' AND code = ${input.resolution_code} AND is_active`);
      if (!code) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'resolution_code',
              code: 'not_allowed',
              message: 'Not an active sanction reason code',
            },
          ],
        });
      }
      if (input.resolution === 'actioned') {
        // Coordinator, 14 Dec 2026: "actioned" only when a case decision applied an action that
        // still stands; otherwise N22 would tell the reporter something untrue.
        const [applied] = row.case_id
          ? await tx.execute<{ ok: boolean }>(sql`
              SELECT true AS ok FROM moderation_actions a
               WHERE a.case_id = ${row.case_id}::uuid AND a.action::text = ANY(${wordArray(APPLIED_ACTIONS)})
                 AND NOT EXISTS (SELECT 1 FROM moderation_actions x WHERE x.reverses_action_id = a.id)
               LIMIT 1`)
          : [];
        if (!applied) {
          throw illegal('No action was applied on this report’s case: decide the case first.');
        }
      }
      await closeOpenCase(tx, actor, row);
      await tx.execute(sql`
        UPDATE reports SET status = ${input.resolution}::report_status_t,
               resolution_code = ${input.resolution_code}, resolved_at = now(), updated_at = now()
         WHERE id = ${reportId}::uuid`);
      const duplicates = await tx.execute<{ id: string }>(sql`
        UPDATE reports SET resolution_code = ${input.resolution_code}, resolved_at = now(),
               updated_at = now()
         WHERE duplicate_of = ${reportId}::uuid AND resolved_at IS NULL
         RETURNING id`);
      if (input.resolution === 'actioned') {
        // N22 (rule 18) to the report's reporter and to each duplicate's: never on a dismissal.
        await queueReportReviewedNotice(tx, reportId);
        for (const duplicate of duplicates) await queueReportReviewedNotice(tx, duplicate.id);
      }
      await audit({
        action: 'report.resolve',
        targetType: 'report',
        targetId: reportId,
        before: { status: row.status },
        after: {
          status: input.resolution,
          resolution_code: input.resolution_code,
          duplicates_closed: duplicates.length,
        },
        plain: ['status', 'resolution_code', 'duplicates_closed'],
      });
      return reportView(await reportInScope(tx, actor, reportId));
    });
  },

  async duplicate(actor, reportId, input) {
    return withAuditedAdminTx(deps.database, actor.context, async (tx, audit) => {
      // Both rows locked in id order, so two links over the same pair cannot cross.
      const [first, second] = [reportId, input.primary_report_id].sort();
      const locked = new Map<string, ReportRow>();
      for (const id of new Set([first!, second!])) {
        locked.set(id, await reportInScope(tx, actor, id, true));
      }
      const row = locked.get(reportId)!;
      const primary = locked.get(input.primary_report_id)!;
      const [dependants] = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM reports WHERE duplicate_of = ${reportId}::uuid`);
      const refusal = duplicateRefusal({
        reportId,
        primaryId: input.primary_report_id,
        reportStatus: row.status,
        primaryStatus: primary.status,
        reportHasDuplicates: (dependants?.n ?? 0) > 0,
      });
      if (refusal) {
        throw illegal(
          {
            self: 'A report cannot be a duplicate of itself.',
            report_not_open: 'This report is already resolved or linked.',
            primary_not_open: 'The primary report is resolved or is itself a duplicate.',
            report_has_duplicates: 'Other reports are duplicates of this one: link them first.',
          }[refusal],
        );
      }
      await closeOpenCase(tx, actor, row);
      await tx.execute(sql`
        UPDATE reports SET status = 'duplicate', duplicate_of = ${input.primary_report_id}::uuid,
               updated_at = now()
         WHERE id = ${reportId}::uuid`);
      await audit({
        action: 'report.duplicate',
        targetType: 'report',
        targetId: reportId,
        before: { status: row.status },
        after: { status: 'duplicate', duplicate_of: input.primary_report_id },
        plain: ['status', 'duplicate_of'],
      });
      return reportView(await reportInScope(tx, actor, reportId));
    });
  },

  async openEvidence(actor, reportId) {
    const idle = idleMinutes(await deps.config.getOr('evidence.viewer_idle_minutes', 10));
    // P-0995: a screenshot's link lives `storage.download_url_seconds` (migration 0281).
    const seconds = clampDownloadSeconds(
      await deps.config.getOr('storage.download_url_seconds', DEFAULT_DOWNLOAD_URL_SECONDS),
    );
    return withAuditedAdminTx(deps.database, actor.context, async (tx, audit) => {
      const row = await reportInScope(tx, actor, reportId);
      const items = await tx.execute<{
        id: string;
        kind: ReportEvidenceView['items'][number]['kind'];
        media_id: string | null;
        snapshot: unknown;
        media_user_id: string | null;
        variants: unknown;
        media_kind: string | null;
        media_status: string | null;
        storage_key: string | null;
        mime_type: string | null;
        frozen_state: string | null;
        frozen_key: string | null;
        frozen_mime: string | null;
        created_at: string;
      }>(sql`
        SELECT e.id, e.kind, e.media_id, e.snapshot, m.user_id AS media_user_id, m.variants,
               m.kind::text AS media_kind, m.storage_key, m.mime_type,
               e.frozen_state, e.frozen_key, e.frozen_mime,
               CASE WHEN m.deleted_at IS NULL THEN m.status::text ELSE 'deleted' END AS media_status,
               ${iso(sql`e.created_at`)} AS created_at
          FROM report_evidence e
          LEFT JOIN media_assets m ON m.id = e.media_id
         WHERE e.report_id = ${reportId}::uuid
         ORDER BY e.created_at, ${EVIDENCE_KIND_RANK}, e.id`);
      const [viewer] = await tx.execute<{ display_name: string; opened_at: string }>(sql`
        SELECT display_name, ${iso(sql`now()`)} AS opened_at
          FROM admin_users WHERE id = ${actor.adminId}::uuid`);
      const view: ReportEvidenceView = {
        report_id: row.id,
        public_ref: row.public_ref,
        include_messages: row.include_messages,
        items: [],
        watermark: {
          display_name: viewer?.display_name ?? 'Admin',
          opened_at: viewer?.opened_at ?? new Date().toISOString(),
        },
        idle_close_minutes: idle,
      };
      // P-1390: signing a rendition reads its link life through the config cache (Redis, then the
      // member pool) once per item, with no statement of this transaction between; P-1396 reads it
      // before the transaction.
      await allowIdle(
        tx,
        idleAllowanceMs(
          REDIS_SETTINGS['vendors.redis.command_timeout_ms'].max + STATEMENT_TIMEOUT_MS.member,
          items.length,
        ),
        'rendition link life read per item',
      );
      for (const item of items) {
        const messageKind =
          item.kind === 'message_snapshot' || item.kind === 'group_message_snapshot';
        const mediaKind = item.kind === 'screenshot' || item.kind === 'media';
        let media: ReportEvidenceView['items'][number]['media'] = null;
        // P-1063 (GAP-MOD09-101): the frozen copy first, signed in `originals` with the evidence
        // store at the same life, answering with the type it was copied as; it outlives the live
        // asset, whose id may be gone (null) by then.
        const frozen =
          mediaKind && item.frozen_state === 'copied' && item.frozen_key && deps.storage
            ? deps.storage.presignDownload(
                { bucket: 'originals', key: item.frozen_key },
                { expiresInSeconds: seconds, ...linkHeaders(item.frozen_mime) },
              )
            : null;
        if (frozen) {
          media = {
            media_id: item.media_id,
            url: frozen.url,
            url_expires_at: frozen.expiresAt.toISOString(),
            frozen: true,
          };
        } else if (mediaKind && item.media_id) {
          // A screenshot is the reporter's own `evidence` upload: its clean copy is in
          // `originals` (P-0760); a reported photo or clip is signed from its renditions.
          const signed =
            item.media_kind === 'evidence'
              ? deps.storage && item.media_user_id && item.media_status && item.storage_key
                ? signEvidenceOriginal(
                    deps.storage,
                    {
                      mediaId: item.media_id,
                      userId: item.media_user_id,
                      kind: item.media_kind,
                      status: item.media_status,
                      storageKey: item.storage_key,
                      mimeType: item.mime_type,
                    },
                    seconds,
                  )
                : null
              : deps.signer && item.media_user_id
                ? await deps.signer.sign({
                    variants: item.variants,
                    userId: item.media_user_id,
                    mediaId: item.media_id,
                    audience: 'admin',
                  })
                : null;
          media = {
            media_id: item.media_id,
            url: signed?.url ?? null,
            url_expires_at: signed?.expires_at ?? null,
            frozen: false,
          };
        }
        view.items.push({
          id: item.id,
          kind: item.kind,
          messages: messageKind ? snapshotMessages(item.snapshot) : null,
          media,
          call: item.kind === 'call_metadata' ? snapshotCall(item.snapshot) : null,
          profile: item.kind === 'profile_snapshot' ? snapshotProfile(item.snapshot) : null,
          created_at: item.created_at,
        });
      }
      // Rule 16: one row per open, with the admin's reason, written before anything is returned;
      // if it fails the transaction rolls back and no evidence leaves.
      await audit({
        action: 'report.evidence.view',
        targetType: 'report',
        targetId: reportId,
        permissionKey: EVIDENCE_READ,
        revealed: ['report_evidence', ...new Set(items.map((item) => item.kind))],
      });
      return view;
    });
  },
});

/**
 * The A33 overview's Reports open tile (P-0970): reports open, triaged or in review now, and those
 * past their due time, as the report list counts them, in the admin's `reports.read` scope.
 */
export const reportQueueCounts = async (
  database: Database,
  actor: { adminId: string; scopes: readonly Scope[] },
): Promise<{ open: number; overdue: number }> => {
  const [row] = await database.db.execute<{ open: number; overdue: number }>(sql`
    SELECT count(*)::int AS open,
           (count(*) FILTER (WHERE reports.sla_due_at < now()))::int AS overdue
      ${REPORT_FROM}
     WHERE reports.status::text = ANY(${OPEN})
       AND ${reportScopeSql(actor.scopes, actor.adminId)}`);
  return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
};
