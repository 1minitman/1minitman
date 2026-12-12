import {
  auditChainRunRequestRoute,
  auditChainStatusRoute,
  auditEntryRoute,
  auditExportRoute,
  auditListRoute,
  roleMatrixExportRoute,
} from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { AuditChainRunRow, AuditEntryRow, AuditLog } from '../application/audit-log';
import { exportItem } from './export-routes';
import { callerFrom } from './sign-in-routes';

// The audit log (MOD-01-API-10, rules 39 and 40, [ADM A07]; parameters TRX-117).

const iso = (date: Date) => date.toISOString();
const isoOrNull = (date: Date | null) => (date ? iso(date) : null);

const entryItem = (row: AuditEntryRow) => ({
  id: row.id,
  created_at: row.createdAt,
  actor_kind: row.actorKind,
  admin_id: row.adminId,
  admin_display_name: row.adminDisplayName,
  session_id: row.sessionId,
  permission_key: row.permissionKey,
  action: row.action,
  target_type: row.targetType,
  target_id: row.targetId,
  reason: row.reason,
  approval_id: row.approvalId,
  ip: row.ip,
  user_agent: row.userAgent,
  request_id: row.requestId,
});

const runItem = (run: AuditChainRunRow) => ({
  id: run.id,
  started_at: iso(run.startedAt),
  finished_at: isoOrNull(run.finishedAt),
  range_from: iso(run.rangeFrom),
  range_to: iso(run.rangeTo),
  rows_checked: run.rowsChecked,
  result: run.result,
  first_bad_chain_seq: run.firstBadChainSeq,
  first_bad_created_at: isoOrNull(run.firstBadCreatedAt),
  last_chain_seq: run.lastChainSeq,
  break_cause: run.breakCause,
  null_chain_seq_rows: run.nullChainSeqRows,
  run_by: run.runBy,
  incident_id: run.incidentId,
});

export const mountAuditRoutes = (
  router: Router,
  deps: { guards: AdminGuards; auditLog: AuditLog; idempotency: IdempotencyStore },
): Router => {
  const { auditLog } = deps;

  // GET only on the list path: the export below is a POST on a longer path with its own guard.
  router.on('GET', auditListRoute.path, deps.guards.requireAdmin('audit.read'));
  router.openapi(auditListRoute, async (c) => {
    const page = await auditLog.list(c.req.valid('query'));
    return c.json({ ...page, items: page.items.map(entryItem) }, 200);
  });

  router.use(auditChainStatusRoute.path, deps.guards.requireAdmin('audit.read'));
  router.openapi(auditChainStatusRoute, async (c) => {
    const { run, rangeRun } = await auditLog.chainStatus();
    return c.json(
      { run: run ? runItem(run) : null, range_run: rangeRun ? runItem(rangeRun) : null },
      200,
    );
  });

  // The guard first, then the key: a step-up refusal never spends the Idempotency-Key (rule 6).
  router.on('POST', auditExportRoute.path, deps.guards.requireAdmin('audit.export'));
  router.on('POST', auditExportRoute.path, idempotent(deps.idempotency));
  router.openapi(auditExportRoute, async (c) => {
    const admin = currentAdmin(c);
    const { reason, ...request } = c.req.valid('json');
    const row = await auditLog.requestExport(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId, reason },
      request,
    );
    return c.json(exportItem(row), 202);
  });

  // "Verify range now" (TRX-181): super admin only, no reason or step-up; the key replays it.
  router.on('POST', auditChainRunRequestRoute.path, deps.guards.requireAdmin('audit.verify_chain'));
  router.on('POST', auditChainRunRequestRoute.path, idempotent(deps.idempotency));
  router.openapi(auditChainRunRequestRoute, async (c) => {
    const admin = currentAdmin(c);
    const { requestId } = await auditLog.requestChainRun(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      c.req.valid('json'),
    );
    return c.json({ request_id: requestId }, 202);
  });

  // [ADM A05] "Export CSV" (GAP-MOD01-42, TRX-184): under `audit.export`, as the audit export.
  router.on('POST', roleMatrixExportRoute.path, deps.guards.requireAdmin('audit.export'));
  router.on('POST', roleMatrixExportRoute.path, idempotent(deps.idempotency));
  router.openapi(roleMatrixExportRoute, async (c) => {
    const admin = currentAdmin(c);
    const { reason, format } = c.req.valid('json');
    const row = await auditLog.requestMatrixExport(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId, reason },
      { format },
    );
    return c.json(exportItem(row), 202);
  });

  // `/audit/:created_at/:id`: two segments, so neither `chain-status`, `chain-runs` nor `exports`
  // reaches it.
  router.on('GET', '/audit/:created_at/:id', deps.guards.requireAdmin('audit.read'));
  router.openapi(auditEntryRoute, async (c) => {
    const { created_at: createdAt, id } = c.req.valid('param');
    const row = await auditLog.entry(createdAt, id);
    if (!row) throw new ProblemError('not_found');
    const { chain, before, after, chainSeq, prevHash, rowHash } = row;
    return c.json(
      {
        ...entryItem(row),
        before,
        after,
        chain_seq: chainSeq,
        prev_hash: prevHash,
        row_hash: rowHash,
        chain: {
          status: chain.status,
          run_id: chain.runId,
          checked_at: isoOrNull(chain.checkedAt),
        },
      },
      200,
    );
  });

  return router;
};
