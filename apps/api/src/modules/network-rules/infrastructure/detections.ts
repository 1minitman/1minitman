import type { Database, Tx } from '@1minitman/db';
import type {
  AdminDetection,
  AdminDetectionPage,
  AdminNetworkResponse,
  AdminNetworkResponsePage,
} from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import { defineKeysetList } from '../../../platform/pagination';
import { withAuditedAdminTx, type ApprovalAuditFn, type AuditContext } from '../../admin-access';

// Detections and their responses (MOD-17-API-04, second part, P-0781; TRX-556; MOD-17 plan §4.1,
// rules 1, 2 and 7; [ADM A32]; GAP-MOD17-06, TRX-026; coordinator rulings of 21 Dec 2026 (d), (e)).
// A response is an approval request of an existing executor: `security.ip_rule.create` (block or
// allow-list the detection's prefix) or MOD-02's `security.rate_limit.update`, each carrying the
// detection's id. When it is asked, the detection becomes `responded` with the request's id and
// `network.response.propose` is audited (rule 7); a rejected or cancelled request reopens it
// (`onClosed`). The engine does not close a request on expiry, so a request past `expires_at`, or
// rejected, cancelled or failed, is a dead response: the detection shows it as such and may be
// proposed again (ruling e, the legal-hold pattern).

export const RESPONSE_ACTIONS = ['security.ip_rule.create', 'security.rate_limit.update'] as const;
export const DETECTION_PROPOSE_AUDIT = 'network.response.propose';
export const DETECTION_DISMISS_AUDIT = 'security.detection.dismiss';
const DETECTIONS = 'security_detections';

type Row = Record<string, unknown>;
const rows = async (tx: Pick<Tx, 'execute'>, query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];
const iso = (v: unknown) =>
  v === null || v === undefined ? null : new Date(v as string).toISOString();

/** A response request's state: an expired pending request reads as `expired` (ruling e). */
const RESPONSE_STATE = sql`CASE
    WHEN a.id IS NULL THEN NULL
    WHEN a.status = 'pending' AND a.expires_at <= now() THEN 'expired'
    ELSE a.status::text END`;

// ---- the link, for the two response executors --------------------------------------------------

/**
 * Whether `detectionId` may receive a response now: open, or responded with a dead response, or
 * already linked to the request being approved (its action and target). Answers its subject.
 */
export const proposable = async (
  tx: Tx,
  detectionId: string,
  self: { action: string; targetId: string | null },
): Promise<{ subjectKind: string; subjectValue: string } | null> => {
  const [row] = await rows(
    tx,
    sql`SELECT d.subject_kind, d.subject_value, d.status,
               ${RESPONSE_STATE} AS response_state, a.action, a.target_id
          FROM security_detections d
          LEFT JOIN admin_approvals a ON a.id = d.response_approval_id
         WHERE d.id = ${detectionId}::uuid FOR UPDATE OF d`,
  );
  if (!row) return null;
  const subject = {
    subjectKind: row.subject_kind as string,
    subjectValue: row.subject_value as string,
  };
  if (row.status === 'open') return subject;
  if (row.status !== 'responded') return null;
  if (
    ['pending', 'approved'].includes(row.response_state as string) &&
    row.action === self.action &&
    row.target_id === self.targetId
  ) {
    return subject;
  }
  return ['expired', 'rejected', 'cancelled', 'failed'].includes(row.response_state as string)
    ? subject
    : null;
};

type AuditFn = ApprovalAuditFn;

/** In the request's transaction: the detection is `responded` with this request (rule 7). */
export const linkDetection = async (
  tx: Tx,
  input: {
    detectionId: string;
    approvalId: string;
    requestedBy: string;
    response: string;
    audit: AuditFn;
  },
): Promise<void> => {
  await tx.execute(sql`
    UPDATE security_detections
       SET status = 'responded', response_approval_id = ${input.approvalId}::uuid,
           resolved_by = ${input.requestedBy}::uuid, resolved_at = now()
     WHERE id = ${input.detectionId}::uuid`);
  await input.audit({
    action: DETECTION_PROPOSE_AUDIT,
    targetType: DETECTIONS,
    targetId: input.detectionId,
    before: null,
    after: {
      status: 'responded',
      response: input.response,
      response_approval_id: input.approvalId,
    },
    plain: ['status', 'response', 'response_approval_id'],
  });
};

/**
 * A rejected or cancelled request reopens the detection it answered, unless a newer response has
 * replaced it (the link names this request only).
 */
export const reopenDetection = async (tx: Tx, approvalId: string): Promise<void> => {
  await tx.execute(sql`
    UPDATE security_detections
       SET status = 'open', response_approval_id = NULL, resolved_by = NULL, resolved_at = NULL
     WHERE status = 'responded' AND response_approval_id = ${approvalId}::uuid`);
};

// ---- reads and dismissal -----------------------------------------------------------------------

const detectionTable = pgTable('security_detections', {
  id: uuid('id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});
export const detectionList = defineKeysetList({
  list: 'admin.network.detections',
  sorts: {
    'created_at:desc': { column: detectionTable.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: detectionTable.id,
});
const approvalTable = pgTable('admin_approvals', {
  id: uuid('id').notNull(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
});
export const responseList = defineKeysetList({
  list: 'admin.network.responses',
  sorts: {
    'requested_at:desc': {
      column: approvalTable.requestedAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: approvalTable.id,
});

const DETECTION_COLUMNS = sql`security_detections.id::text AS id, security_detections.rule_key,
  security_detections.subject_kind, security_detections.subject_value,
  security_detections.window_start, security_detections.window_end, security_detections.evidence,
  security_detections.status, security_detections.response_approval_id::text AS response_approval_id,
  security_detections.incident_id::text AS incident_id,
  security_detections.resolved_by::text AS resolved_by, security_detections.resolved_at,
  security_detections.created_at, ${RESPONSE_STATE} AS response_state`;

const toDetection = (row: Row): AdminDetection => ({
  id: row.id as string,
  rule_key: row.rule_key as string,
  subject_kind: row.subject_kind as AdminDetection['subject_kind'],
  subject_value: row.subject_value as string,
  window_start: iso(row.window_start)!,
  window_end: iso(row.window_end)!,
  evidence: (row.evidence as Record<string, unknown>) ?? {},
  status: row.status as AdminDetection['status'],
  response_approval_id: (row.response_approval_id as string | null) ?? null,
  response_state: (row.response_state as AdminDetection['response_state']) ?? null,
  incident_id: (row.incident_id as string | null) ?? null,
  resolved_by: (row.resolved_by as string | null) ?? null,
  resolved_at: iso(row.resolved_at),
  created_at: iso(row.created_at)!,
});

export type DismissResult =
  { ok: true; value: AdminDetection } | { ok: false; code: 'not_found' | 'illegal_state' };

export interface DetectionStore {
  list(q: {
    status?: AdminDetection['status'] | undefined;
    limit: number;
    cursor?: string | undefined;
  }): Promise<AdminDetectionPage>;
  get(id: string): Promise<AdminDetection | null>;
  responses(q: {
    state?: string | undefined;
    limit: number;
    cursor?: string | undefined;
  }): Promise<AdminNetworkResponsePage>;
  dismiss(context: AuditContext, id: string, adminId: string): Promise<DismissResult>;
}

class Stop extends Error {
  constructor(readonly code: 'not_found' | 'illegal_state') {
    super(code);
  }
}

export const createDetectionStore = (database: Database): DetectionStore => {
  const one = async (tx: Pick<Tx, 'execute'>, id: string) => {
    const [row] = await rows(
      tx,
      sql`SELECT ${DETECTION_COLUMNS} FROM security_detections
           LEFT JOIN admin_approvals a ON a.id = security_detections.response_approval_id
          WHERE security_detections.id = ${id}::uuid`,
    );
    return row ? toDetection(row) : null;
  };
  return {
    async list({ status, limit, cursor }) {
      const page = detectionList.plan({
        limit,
        sort: 'created_at:desc',
        ...(cursor ? { cursor } : {}),
      });
      const filters: SQL[] = [sql`true`];
      if (status) filters.push(sql`security_detections.status = ${status}`);
      if (page.where) filters.push(page.where);
      const found = await rows(
        database.db,
        sql`SELECT ${DETECTION_COLUMNS}, ${page.key} AS cursor_key FROM security_detections
             LEFT JOIN admin_approvals a ON a.id = security_detections.response_approval_id
             WHERE ${sql.join(filters, sql` AND `)}
             ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
      );
      return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toDetection);
    },
    get: (id) => one(database.db, id),
    async responses({ state, limit, cursor }) {
      const page = responseList.plan({
        limit,
        sort: 'requested_at:desc',
        ...(cursor ? { cursor } : {}),
      });
      const state_ = sql`CASE WHEN admin_approvals.status = 'pending' AND admin_approvals.expires_at <= now()
                              THEN 'expired' ELSE admin_approvals.status::text END`;
      const filters: SQL[] = [
        sql`admin_approvals.action IN ${sql`(${sql.join(
          RESPONSE_ACTIONS.map((a) => sql`${a}`),
          sql`, `,
        )})`}`,
        sql`admin_approvals.payload -> 'after' ->> 'detection_id' IS NOT NULL`,
      ];
      if (state) filters.push(sql`${state_} = ${state}`);
      if (page.where) filters.push(page.where);
      const found = await rows(
        database.db,
        sql`SELECT admin_approvals.id::text AS id, admin_approvals.action,
                   ${state_} AS state, admin_approvals.requested_by::text AS requested_by,
                   admin_approvals.requested_at, admin_approvals.expires_at,
                   admin_approvals.target_id,
                   d.id::text AS detection_id, d.rule_key, d.subject_kind, d.subject_value,
                   ${page.key} AS cursor_key
              FROM admin_approvals
              LEFT JOIN security_detections d
                ON d.id = (admin_approvals.payload -> 'after' ->> 'detection_id')::uuid
             WHERE ${sql.join(filters, sql` AND `)}
             ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
      );
      const toResponse = (row: Row): AdminNetworkResponse => ({
        approval_id: row.id as string,
        type: row.action === 'security.rate_limit.update' ? 'rate_limit' : 'ip_rule',
        state: row.state as AdminNetworkResponse['state'],
        requested_by: (row.requested_by as string | null) ?? null,
        requested_at: iso(row.requested_at)!,
        expires_at: iso(row.expires_at)!,
        target_id: (row.target_id as string | null) ?? null,
        detection:
          row.detection_id === null
            ? null
            : {
                id: row.detection_id as string,
                rule_key: row.rule_key as string,
                subject_kind: row.subject_kind as AdminDetection['subject_kind'],
                subject_value: row.subject_value as string,
              },
      });
      return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toResponse);
    },
    async dismiss(context, id, adminId) {
      try {
        await withAuditedAdminTx(database, context, async (tx, audit) => {
          const [row] = await rows(
            tx,
            sql`SELECT d.status, ${RESPONSE_STATE} AS response_state FROM security_detections d
                  LEFT JOIN admin_approvals a ON a.id = d.response_approval_id
                 WHERE d.id = ${id}::uuid FOR UPDATE OF d`,
          );
          if (!row) throw new Stop('not_found');
          const dismissible =
            row.status === 'open' ||
            (row.status === 'responded' &&
              ['expired', 'rejected', 'cancelled', 'failed'].includes(
                row.response_state as string,
              ));
          if (!dismissible) throw new Stop('illegal_state');
          await tx.execute(sql`
            UPDATE security_detections
               SET status = 'dismissed', resolved_by = ${adminId}::uuid, resolved_at = now()
             WHERE id = ${id}::uuid`);
          await audit({
            action: DETECTION_DISMISS_AUDIT,
            targetType: DETECTIONS,
            targetId: id,
            before: { status: row.status },
            after: { status: 'dismissed' },
            plain: ['status'],
          });
        });
      } catch (error) {
        if (error instanceof Stop) return { ok: false, code: error.code };
        throw error;
      }
      return { ok: true, value: (await one(database.db, id))! };
    },
  };
};
