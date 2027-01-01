import type { FieldCode, ProblemCode } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { adminApprovals, adminAuditLog, remoteConfig } from '@1minitman/db/schema';
import { and, asc, eq, gt, gte, isNull, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList, type ListPage } from '../../../platform/pagination';
import {
  sameFields,
  type ApprovalExecutor,
  type ApprovalFields,
  type ApprovalPayload,
  type ApprovalRegistry,
} from '../application/approval-registry';
import type { Caller } from '../application/sign-in-ports';
import { AUDIT_MASKED } from '../domain/audit-diff';
import { scopeAllows, type Scope } from '../domain/scope';
import { withAuditedAdminTx, type AuditContext, type AuditFn } from './audit-writer';

// The approval engine (MOD-01-API-06; rules 7, 32–36 and 47; [ADM A06]). Four eyes: one admin
// asks, another decides, and the change runs once, in the transaction that records it.
//
// Request: the executor of the action reads the touched fields of the target; they are stored
// with the change as `payload = { before, after }`, `expires_at` comes from
// `admin.approval_expiry_hours` (rule 47), and `<action>.request` is audited.
// Approve: the row is locked; the approver is not the requester (rule 32), is the named
// approver if there is one, and holds the request's permission in the target's scope (rule
// 33); the target's touched fields still equal `before` (rule 34); then, in one transaction,
// the decision, the change and their audit rows (rule 35). A provider failure rolls back the
// change only: the request is `failed` with the code, and can be approved again (a retry).

/** `fields` with each of `hidden` that it has shown as `[masked]` (TRX-120). */
export const maskFields = (fields: ApprovalFields, hidden: readonly string[]): ApprovalFields =>
  Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      hidden.includes(key) && value !== null && value !== undefined ? AUDIT_MASKED : value,
    ]),
  );

/** `admin_approvals.status` (`approval_status_t`). */
export type ApprovalStatus =
  'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'cancelled' | 'failed';

export interface ApprovalRow {
  id: string;
  permissionKey: string;
  action: string;
  targetType: string;
  targetId: string | null;
  payload: ApprovalPayload;
  reason: string;
  requestedBy: string;
  requestedAt: Date;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  executedAt: Date | null;
  executionError: string | null;
  expiresAt: Date;
  approverId: string | null;
}

/**
 * Why the reader cannot approve a request now (GAP-MOD01-44), in the order `approve` checks:
 * the requester (rule 32); inactive, or barred by the action's executor; a permission not held
 * at all (`permission` names it); held, but not in the target's scope; another admin named;
 * not pending (decided, past its expiry, or its requester deactivated).
 */
export type DecisionRefusalReason =
  'requester' | 'not_eligible' | 'permission' | 'scope' | 'named_approver' | 'not_pending';
export interface DecisionRefusal {
  reason: DecisionRefusalReason;
  permission: string | null;
}

export interface ApprovalDetail extends ApprovalRow {
  /** The touched fields as they are now; null when the target is gone or has no executor. */
  current: ApprovalFields | null;
  /** The audit rows that carry this approval's id, oldest first. */
  audit: { id: string; action: string; adminId: string | null; createdAt: Date }[];
  /** Null when the reader may approve it now (GAP-MOD01-44). */
  refusal: DecisionRefusal | null;
}

/** Who acts, from the route: the session's admin and the request's caller details. */
export interface ApprovalActor {
  caller: Caller;
  adminId: string;
  sessionId: string;
}

/** What a request names: the action's executor, its target, the change, the reason. */
export type ApprovalRequestInput = {
  action: string;
  targetId: string | null;
  change: unknown;
  reason: string;
  approverId?: string | null;
};

export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };

export type ApprovalTab = 'waiting' | 'mine' | 'all';

export interface ApprovalListFilter {
  tab: ApprovalTab;
  status?: ApprovalStatus;
  permissionKey?: string;
  /** GAP-MOD01-46. */
  requesterId?: string;
  targetType?: string;
  /** `requested_at` from (inclusive) and to (exclusive). */
  from?: Date;
  to?: Date;
}

/** The key of rule 47; read on every request, never cached. */
export const APPROVAL_EXPIRY_KEY = 'admin.approval_expiry_hours';
/** The permission an approver holds besides the request's own (rule 33). */
export const DECIDE_PERMISSION = 'approvals.decide';
/** The permission that shows every request, not only one's own (§4.1 A06). */
export const READ_PERMISSION = 'approvals.read';

/**
 * `GET /approvals`: newest first by default, the id breaking ties. Sorts are `field:direction`
 * (GAP-MOD01-45, [ADM §1.4]); the contract maps a bare field to its first listed direction.
 */
export const approvalList = defineKeysetList({
  list: 'admin.approvals',
  sorts: {
    'requested_at:desc': {
      column: adminApprovals.requestedAt,
      kind: 'timestamp',
      direction: 'desc',
    },
    'requested_at:asc': { column: adminApprovals.requestedAt, kind: 'timestamp', direction: 'asc' },
    'expires_at:asc': { column: adminApprovals.expiresAt, kind: 'timestamp', direction: 'asc' },
    'expires_at:desc': { column: adminApprovals.expiresAt, kind: 'timestamp', direction: 'desc' },
  },
  formerly: { 'requested_at:desc': 'requested_at' },
  id: adminApprovals.id,
});

const columns = {
  id: adminApprovals.id,
  permissionKey: adminApprovals.permissionKey,
  action: adminApprovals.action,
  targetType: adminApprovals.targetType,
  targetId: adminApprovals.targetId,
  payload: adminApprovals.payload,
  reason: adminApprovals.reason,
  requestedBy: adminApprovals.requestedBy,
  requestedAt: adminApprovals.requestedAt,
  status: adminApprovals.status,
  decidedBy: adminApprovals.decidedBy,
  decidedAt: adminApprovals.decidedAt,
  decisionNote: adminApprovals.decisionNote,
  executedAt: adminApprovals.executedAt,
  executionError: adminApprovals.executionError,
  expiresAt: adminApprovals.expiresAt,
  approverId: adminApprovals.approverId,
};

/** A refusal inside the transaction: it rolls back, and nothing is written. */
class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
const refuse = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Refused({ ok: false, code, ...(details ? { details } : {}) });
};

const fieldError = (path: string, code: FieldCode, message: string) => ({
  errors: [{ path, code, message }],
});

export const contextOf = (
  actor: ApprovalActor,
  permissionKey: string,
  reason: string,
): AuditContext => ({
  actorKind: 'admin',
  adminId: actor.adminId,
  sessionId: actor.sessionId,
  permissionKey,
  reason,
  ...(actor.caller.ip ? { ip: actor.caller.ip } : {}),
  ...(actor.caller.userAgent ? { userAgent: actor.caller.userAgent } : {}),
  ...(actor.caller.requestId ? { requestId: actor.caller.requestId } : {}),
});

/** The scopes `permission` is held in now by `adminId`, read in `tx`. */
const scopesIn = async (tx: Tx, adminId: string, permission: string): Promise<Scope[]> => {
  const rows = await tx.execute<{ scope_kind: Scope['kind']; scope_value: string | null }>(sql`
    SELECT DISTINCT scope_kind, scope_value FROM v_admin_effective_permissions
    WHERE admin_id = ${adminId} AND permission_key = ${permission}`);
  return rows.map((row) => ({ kind: row.scope_kind, value: row.scope_value }));
};

const isActive = async (tx: Tx, adminId: string): Promise<boolean> => {
  const rows = await tx.execute<{ ok: boolean }>(sql`
    SELECT true AS ok FROM admin_users WHERE id = ${adminId} AND status = 'active'`);
  return rows.length > 0;
};

/**
 * What happened to a request, after its transaction committed. The composition root wires it
 * to the approval events and bell rows (`approval-announcer.ts`, TRX-116).
 */
export interface ApprovalSettled {
  approvalId: string;
  permissionKey: string;
  status: ApprovalStatus;
}

export interface ApprovalEngineDeps {
  database: Database;
  registry: ApprovalRegistry;
  now?: () => Date;
  /** Called after every committed request and decision; its failure changes no answer. */
  settled?: (event: ApprovalSettled) => Promise<void>;
}

export const createApprovalEngine = ({
  database,
  registry,
  now = () => new Date(),
  settled,
}: ApprovalEngineDeps) => {
  const announce = async (row: { id: string; permissionKey: string; status: ApprovalStatus }) => {
    await settled?.({
      approvalId: row.id,
      permissionKey: row.permissionKey,
      status: row.status,
    }).catch(() => undefined);
  };

  const executorOf = (action: string): ApprovalExecutor => {
    const executor = registry.get(action);
    // A stored request whose executor is not registered is a deployment fault, not a refusal.
    if (!executor) throw new Error(`no approval executor is registered for ${action}`);
    return executor;
  };

  /**
   * Rule 33: `adminId` may decide a request for `executor`'s target: active, not the requester
   * (rule 32 is checked first by the callers, with its own code), holding the decide permission
   * and the request's own permission in a scope that covers the target. Not held at all: 403
   * `permission` with the missing key; held, but not for this target: 404 (rule 2).
   */
  const eligibility = async (
    tx: Tx,
    adminId: string,
    request: { permissionKey: string; targetId: string | null },
    executor: ApprovalExecutor,
    change: ApprovalFields,
  ): Promise<{
    why: 'inactive' | 'permission' | 'scope' | 'barred';
    permission: string;
  } | null> => {
    if (!(await isActive(tx, adminId))) return { why: 'inactive', permission: DECIDE_PERMISSION };
    const target = executor.scopeOf ? await executor.scopeOf(tx, request.targetId, change) : {};
    const needed = [
      DECIDE_PERMISSION,
      request.permissionKey,
      ...(executor.alsoNeeds?.(change) ?? []),
    ];
    for (const permission of needed) {
      const scopes = await scopesIn(tx, adminId, permission);
      if (scopes.length === 0) return { why: 'permission', permission };
      if (!scopeAllows(scopes, target, adminId)) return { why: 'scope', permission };
    }
    if (executor.barred && (await executor.barred(tx, adminId, request.targetId, change))) {
      return { why: 'barred', permission: request.permissionKey };
    }
    if (executor.mayDecide && !(await executor.mayDecide(tx, adminId))) {
      return { why: 'barred', permission: request.permissionKey };
    }
    return null;
  };

  const mayDecide = async (
    tx: Tx,
    adminId: string,
    request: { permissionKey: string; targetId: string | null },
    executor: ApprovalExecutor,
    change: ApprovalFields,
  ): Promise<Refusal | null> => {
    const found = await eligibility(tx, adminId, request, executor, change);
    if (!found) return null;
    if (found.why === 'scope') return { ok: false, code: 'not_found' };
    return { ok: false, code: 'permission', details: { permission: found.permission } };
  };

  /**
   * What `approve` would refuse this reader now, without locking or writing (GAP-MOD01-44): the
   * same checks in the same order as `decidable` with approve's statuses.
   */
  const decisionFor = async (
    tx: Tx,
    adminId: string,
    row: ApprovalRow,
    executor: ApprovalExecutor | undefined,
    change: ApprovalFields | null,
  ): Promise<DecisionRefusal | null> => {
    if (row.requestedBy === adminId) return { reason: 'requester', permission: null };
    if (!executor || !change) return { reason: 'not_eligible', permission: null };
    const found = await eligibility(tx, adminId, row, executor, change);
    if (found) {
      const reason =
        found.why === 'inactive' || found.why === 'barred' ? 'not_eligible' : found.why;
      return { reason, permission: found.why === 'permission' ? found.permission : null };
    }
    if (row.approverId && row.approverId !== adminId) {
      return { reason: 'named_approver', permission: null };
    }
    const notPending = { reason: 'not_pending', permission: null } as const;
    if (row.status !== 'pending' && row.status !== 'failed') return notPending;
    const [requester] = await tx.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM admin_users WHERE id = ${row.requestedBy}`);
    if (requester?.status === 'deactivated') return notPending;
    if (row.status === 'pending' && row.expiresAt <= now()) return notPending;
    return null;
  };

  /**
   * Reads `admin.approval_expiry_hours`: a whole number within the key's own bounds, or null
   * when the key is missing or its value is not one (rule 47: no fallback).
   */
  const expiryHours = async (tx: Tx): Promise<number | null> => {
    const [row] = await tx
      .select({ value: remoteConfig.value, min: remoteConfig.minValue, max: remoteConfig.maxValue })
      .from(remoteConfig)
      .where(eq(remoteConfig.key, APPROVAL_EXPIRY_KEY))
      .limit(1);
    if (!row || (typeof row.value !== 'number' && typeof row.value !== 'string')) return null;
    const hours = Number(row.value);
    if (!Number.isInteger(hours) || hours <= 0) return null;
    if (row.min !== null && hours < Number(row.min)) return null;
    if (row.max !== null && hours > Number(row.max)) return null;
    return hours;
  };

  const lockRow = async (tx: Tx, approvalId: string): Promise<ApprovalRow> => {
    const [row] = await tx
      .select(columns)
      .from(adminApprovals)
      .where(eq(adminApprovals.id, approvalId))
      .for('update');
    if (!row) return refuse('not_found');
    return row as ApprovalRow;
  };

  const settle = async <T>(work: () => Promise<T>): Promise<T | Refusal> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Refused) return error.refusal;
      throw error;
    }
  };

  /**
   * A request's checks and rows in `tx`: parse, the expiry key (rule 47), the target, the
   * executor's bars and checks, the optional named approver (GAP-MOD01-10 (b)), the row and its
   * `<action>.request` audit. A refusal throws `Refused`.
   */
  const requestCore = async (
    tx: Tx,
    audit: AuditFn,
    actor: ApprovalActor,
    input: ApprovalRequestInput,
    options: { requester: boolean },
  ): Promise<{ ok: true; approvalId: string; expiresAt: Date }> => {
    const executor = executorOf(input.action);
    const change = executor.parse(input.change);
    if (!change)
      return refuse('validation', fieldError('', 'invalid_format', 'not a valid change'));
    if (options.requester) {
      // P-0681 (coordinator): a request filed inside another module's transaction has no
      // route guard in front of it, so the requester must hold the request's own
      // permission in a scope that covers the target, as the route would demand.
      const scopes = await scopesIn(tx, actor.adminId, executor.permissionKey);
      if (scopes.length === 0) {
        return refuse('permission', { permission: executor.permissionKey });
      }
      const target = executor.scopeOf ? await executor.scopeOf(tx, input.targetId, change) : {};
      if (!scopeAllows(scopes, target, actor.adminId)) return refuse('not_found');
    }
    const hours = await expiryHours(tx);
    // Rule 47: the key decides, or nothing is requested (coordinator, 8 Dec 2026).
    if (hours === null) return refuse('dependency_unavailable');
    const before = await executor.current(tx, input.targetId, change);
    if (before === null) return refuse('not_found');
    if (executor.barred && (await executor.barred(tx, actor.adminId, input.targetId, change))) {
      return refuse('permission', { permission: executor.permissionKey });
    }
    const checked = executor.check ? await executor.check(tx, input.targetId, change) : null;
    if (checked) return refuse(checked.code, checked.details);
    if (input.approverId) {
      if (input.approverId === actor.adminId) {
        return refuse(
          'validation',
          fieldError('approver_id', 'self', 'the requester cannot approve'),
        );
      }
      const refusal = await mayDecide(
        tx,
        input.approverId,
        { permissionKey: executor.permissionKey, targetId: input.targetId },
        executor,
        change,
      );
      // The named admin cannot decide it: the field is wrong, whatever the reason.
      if (refusal) {
        return refuse(
          'validation',
          fieldError('approver_id', 'not_allowed', 'this admin cannot decide the request'),
        );
      }
    }
    const payload: ApprovalPayload = { before, after: change };
    const [row] = await tx
      .insert(adminApprovals)
      .values({
        permissionKey: executor.permissionKey,
        action: executor.action,
        targetType: executor.targetType,
        targetId: input.targetId,
        payload,
        reason: input.reason,
        requestedBy: actor.adminId,
        // The transaction's clock, as the audit row's: the detail finds its rows from it.
        requestedAt: sql`now()`,
        expiresAt: sql`now() + make_interval(hours => ${hours}::int)`,
        approverId: input.approverId ?? null,
      })
      .returning({ id: adminApprovals.id, expiresAt: adminApprovals.expiresAt });
    if (!row) throw new Error('admin_approvals insert returned no row');
    const { expiresAt } = row;
    await audit({
      action: `${executor.action}.request`,
      // Under the request's own permission, also inside another module's transaction.
      permissionKey: executor.permissionKey,
      targetType: executor.targetType,
      ...(input.targetId === null ? {} : { targetId: input.targetId }),
      approvalId: row.id,
      before: null,
      after: {
        status: 'pending',
        expires_at: expiresAt.toISOString(),
        ...(input.approverId ? { approver_id: input.approverId } : {}),
      },
      plain: ['status', 'expires_at', 'approver_id'],
    });
    await executor.afterRequest?.(tx, {
      approvalId: row.id,
      targetId: input.targetId,
      change,
      requestedBy: actor.adminId,
      audit,
    });
    return { ok: true as const, approvalId: row.id, expiresAt };
  };

  /**
   * Rule 7: the action does not run; a request is stored and the route answers 202 with its id
   * and expiry, in its own audited transaction.
   */
  const request = (
    actor: ApprovalActor,
    input: ApprovalRequestInput,
  ): Promise<{ ok: true; approvalId: string; expiresAt: Date } | Refusal> => {
    const executor = executorOf(input.action);
    return settle(() =>
      withAuditedAdminTx(
        database,
        contextOf(actor, executor.permissionKey, input.reason),
        (tx, audit) => requestCore(tx, audit, actor, input, { requester: false }),
      ),
    );
  };

  /**
   * The same request filed inside the caller's own audited transaction (P-0681, TRX-461): a ban
   * decided in a case or an unban from an appeal waits for its approval in the decision's own
   * transaction. A refusal throws its problem, so the caller's transaction rolls back and nothing
   * is stored; `afterCommit` announces the request and must run only after the caller commits.
   */
  const requestInTx = async (
    tx: Tx,
    audit: AuditFn,
    actor: ApprovalActor,
    input: ApprovalRequestInput,
  ): Promise<{ approvalId: string; expiresAt: Date; afterCommit: () => Promise<void> }> => {
    try {
      const done = await requestCore(tx, audit, actor, input, { requester: true });
      const { permissionKey } = executorOf(input.action);
      return {
        approvalId: done.approvalId,
        expiresAt: done.expiresAt,
        afterCommit: () => announce({ id: done.approvalId, permissionKey, status: 'pending' }),
      };
    } catch (error) {
      if (error instanceof Refused) {
        throw new ProblemError(error.refusal.code, error.refusal.details ?? {});
      }
      throw error;
    }
  };

  /** The checks every decision shares: rules 32, 33 and 36, and the named approver. */
  const decidable = async (
    tx: Tx,
    actor: ApprovalActor,
    row: ApprovalRow,
    statuses: readonly ApprovalStatus[],
  ): Promise<{ executor: ApprovalExecutor; change: ApprovalFields }> => {
    // The requester knows their own request; anyone else learns nothing of its state until the
    // scope check has passed: outside it the request does not exist for them (rule 2).
    if (row.requestedBy === actor.adminId) return refuse('approval_self');
    const executor = executorOf(row.action);
    const change = executor.parse(row.payload.after);
    if (!change) throw new Error(`the stored change of approval ${row.id} no longer parses`);
    const refusal = await mayDecide(tx, actor.adminId, row, executor, change);
    if (refusal) return refuse(refusal.code, refusal.details);
    if (row.approverId && row.approverId !== actor.adminId) {
      return refuse('permission', { permission: DECIDE_PERMISSION });
    }
    if (!statuses.includes(row.status)) return refuse('not_pending');
    // A leaver's request never runs (TRX-120): deactivation cancels the pending ones, and a
    // `failed` one, which has a decider and so cannot be cancelled, is refused here.
    const [requester] = await tx.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM admin_users WHERE id = ${row.requestedBy}`);
    if (requester?.status === 'deactivated') {
      return refuse('illegal_state', { detail: 'the requester has been deactivated' });
    }
    // Past its expiry and not yet marked by the job: not decidable, and left for the job.
    if (row.status === 'pending' && row.expiresAt <= now()) return refuse('not_pending');
    return { executor, change };
  };

  /**
   * Rules 34 and 35. Approves a `pending` request, or retries a `failed` one, and executes it.
   * On a provider failure the decision is kept and the request is `failed`; the answer is the
   * executor's problem code.
   */
  const approve = async (
    actor: ApprovalActor,
    approvalId: string,
    note: string | null,
  ): Promise<{ ok: true; approval: ApprovalRow } | (Refusal & { failedRow?: ApprovalRow })> => {
    const outcome = await settle(async () => {
      // The reason the decision is audited with: the note, or else the request's own reason,
      // so every row has one (rule 5).
      const [peek] = await database.db
        .select({ reason: adminApprovals.reason })
        .from(adminApprovals)
        .where(eq(adminApprovals.id, approvalId))
        .limit(1);
      if (!peek) return refuse('not_found');
      return withAuditedAdminTx(
        database,
        contextOf(actor, DECIDE_PERMISSION, note ?? peek.reason),
        async (tx, audit) => {
          const row = await lockRow(tx, approvalId);
          const { executor, change } = await decidable(tx, actor, row, ['pending', 'failed']);
          const live = await executor.current(tx, row.targetId, change);
          if (!sameFields(row.payload.before, live)) return refuse('approval_target_changed');
          const checked = executor.check ? await executor.check(tx, row.targetId, change) : null;
          if (checked) return refuse(checked.code, checked.details);
          const at = now();
          const target = row.targetId === null ? {} : { targetId: row.targetId };
          if (row.status === 'pending') {
            await tx
              .update(adminApprovals)
              .set({
                status: 'approved',
                decidedBy: actor.adminId,
                decidedAt: at,
                decisionNote: note,
              })
              .where(eq(adminApprovals.id, row.id));
            await audit({
              action: 'approval.approve',
              targetType: 'admin_approval',
              targetId: row.id,
              approvalId: row.id,
              before: { status: 'pending' },
              after: { status: 'approved' },
              plain: ['status'],
            });
          }
          let failure: ProblemError | null = null;
          let notify: (() => Promise<void>) | null = null;
          try {
            // A savepoint: a provider failure undoes the change and nothing else.
            await tx.transaction(async (inner) => {
              // A retry runs as an approved request: in production the config tables' trigger
              // (`enforce_config_approval`) accepts a write only under an `approved` approval.
              // If this try fails too, the savepoint puts `failed` back.
              if (row.status === 'failed') {
                await inner
                  .update(adminApprovals)
                  .set({ status: 'approved', executionError: null })
                  .where(eq(adminApprovals.id, row.id));
              }
              const done = await executor.execute(inner, {
                approvalId: row.id,
                targetId: row.targetId,
                change,
                requestedBy: row.requestedBy,
                audit,
              });
              notify = done.afterCommit ?? null;
              // A created target is named now: unknown when the request was filed.
              const made = row.targetId === null ? done.createdId : undefined;
              await inner
                .update(adminApprovals)
                .set({
                  status: 'executed',
                  executedAt: at,
                  executionError: null,
                  ...(made === undefined ? {} : { targetId: made }),
                })
                .where(eq(adminApprovals.id, row.id));
              await audit({
                action: executor.action,
                targetType: executor.targetType,
                ...(made === undefined ? target : { targetId: made }),
                approvalId: row.id,
                permissionKey: row.permissionKey,
                reason: row.reason,
                before: done.before,
                after: done.after,
                ...(done.plain ? { plain: done.plain } : {}),
              });
              await audit({
                action: 'approval.execute',
                targetType: 'admin_approval',
                targetId: row.id,
                approvalId: row.id,
                before: { status: row.status === 'failed' ? 'failed' : 'approved' },
                after: { status: 'executed' },
                plain: ['status'],
              });
            });
          } catch (error) {
            if (!(error instanceof ProblemError)) throw error;
            failure = error;
          }
          if (failure) {
            notify = null;
            await tx
              .update(adminApprovals)
              .set({ status: 'failed', executionError: failure.code })
              .where(eq(adminApprovals.id, row.id));
            await audit({
              action: 'approval.execute_fail',
              targetType: 'admin_approval',
              targetId: row.id,
              approvalId: row.id,
              before: { status: row.status === 'failed' ? 'failed' : 'approved' },
              after: { status: 'failed', execution_error: failure.code },
              plain: ['status', 'execution_error'],
            });
          }
          const [after] = await tx
            .select(columns)
            .from(adminApprovals)
            .where(eq(adminApprovals.id, row.id));
          // Set inside the savepoint's callback, which control-flow analysis does not follow.
          const news = notify as (() => Promise<void>) | null;
          return { approval: after as ApprovalRow, failure, notify: news };
        },
      );
    });
    if ('ok' in outcome) return outcome;
    // Committed: the executor's news goes out now, and its failure changes no answer.
    if (outcome.notify) await outcome.notify().catch(() => undefined);
    if (outcome.failure) {
      // The request is now `failed`; the client reads it again to show the state.
      return {
        ok: false,
        code: outcome.failure.code,
        details: { ...outcome.failure.details },
        failedRow: outcome.approval,
      };
    }
    return { ok: true, approval: outcome.approval };
  };

  /** Rules 32 and 33: a pending request is refused, with a note of 5–2,000 characters. */
  const reject = (
    actor: ApprovalActor,
    approvalId: string,
    note: string,
  ): Promise<{ ok: true; approval: ApprovalRow } | Refusal> =>
    settle(() =>
      withAuditedAdminTx(database, contextOf(actor, DECIDE_PERMISSION, note), async (tx, audit) => {
        const row = await lockRow(tx, approvalId);
        await decidable(tx, actor, row, ['pending']);
        const [after] = await tx
          .update(adminApprovals)
          .set({
            status: 'rejected',
            decidedBy: actor.adminId,
            decidedAt: now(),
            decisionNote: note,
          })
          .where(eq(adminApprovals.id, row.id))
          .returning(columns);
        await audit({
          action: 'approval.reject',
          targetType: 'admin_approval',
          targetId: row.id,
          approvalId: row.id,
          before: { status: 'pending' },
          after: { status: 'rejected' },
          plain: ['status'],
        });
        await registry.get(row.action)?.onClosed?.(tx, {
          approvalId: row.id,
          targetId: row.targetId,
          status: 'rejected',
          note,
          closedBy: actor.adminId,
          audit,
        });
        return { ok: true as const, approval: after as ApprovalRow };
      }),
    );

  /** Only the requester, while the request is pending and not past its expiry. */
  const cancel = (
    actor: ApprovalActor,
    approvalId: string,
  ): Promise<{ ok: true; approval: ApprovalRow } | Refusal> =>
    settle(async () => {
      const [peek] = await database.db
        .select({ reason: adminApprovals.reason, permissionKey: adminApprovals.permissionKey })
        .from(adminApprovals)
        .where(eq(adminApprovals.id, approvalId))
        .limit(1);
      if (!peek) return refuse('not_found');
      return withAuditedAdminTx(
        database,
        contextOf(actor, peek.permissionKey, peek.reason),
        async (tx, audit) => {
          const row = await lockRow(tx, approvalId);
          // Someone else's request is not theirs to cancel, and not shown as one.
          if (row.requestedBy !== actor.adminId) return refuse('not_found');
          if (row.status !== 'pending' || row.expiresAt <= now()) return refuse('not_pending');
          const [after] = await tx
            .update(adminApprovals)
            .set({ status: 'cancelled' })
            .where(eq(adminApprovals.id, row.id))
            .returning(columns);
          await audit({
            action: 'approval.cancel',
            targetType: 'admin_approval',
            targetId: row.id,
            approvalId: row.id,
            before: { status: 'pending' },
            after: { status: 'cancelled' },
            plain: ['status'],
          });
          await registry.get(row.action)?.onClosed?.(tx, {
            approvalId: row.id,
            targetId: row.targetId,
            status: 'cancelled',
            note: null,
            closedBy: actor.adminId,
            audit,
          });
          return { ok: true as const, approval: after as ApprovalRow };
        },
      );
    });

  // `approvals.read` and `approvals.decide` are global-only permissions (no other allowed
  // scope in the catalogue), so holding one is holding it everywhere.
  // P-1404 (TRX-1179): inside a transaction it reads on that transaction, never on a second
  // connection of the same pool, which a full pool would never hand over.
  const holds = async (adminId: string, permission: string, tx?: Tx) =>
    (
      await (tx ?? database.db).execute(sql`
        SELECT 1 FROM v_admin_effective_permissions
        WHERE admin_id = ${adminId} AND permission_key = ${permission}
        LIMIT 1`)
    ).length > 0;

  /**
   * Pending requests the admin could open and decide: never one that would answer 404 when
   * opened, which would show that it exists. How a request's target matches a scope is known
   * only to its executor, and no executor defines it in SQL yet (GAP-MOD01-20), so the list
   * fails closed: it shows a request only to an admin who holds the decide permission and the
   * request's permission in global scope, and who is the named approver when there is one. A
   * scoped approver opens a request from its link; the check there is the executor's.
   */
  const waitingFor = (adminId: string, at: Date): SQL =>
    and(
      eq(adminApprovals.status, 'pending'),
      gt(adminApprovals.expiresAt, at),
      ne(adminApprovals.requestedBy, adminId),
      or(isNull(adminApprovals.approverId), eq(adminApprovals.approverId, adminId)),
      sql`EXISTS (SELECT 1 FROM v_admin_effective_permissions d
                  WHERE d.admin_id = ${adminId} AND d.permission_key = ${DECIDE_PERMISSION}
                    AND d.scope_kind = 'global')`,
      sql`EXISTS (SELECT 1 FROM v_admin_effective_permissions k
                  WHERE k.admin_id = ${adminId}
                    AND k.permission_key = ${adminApprovals.permissionKey}
                    AND k.scope_kind = 'global')`,
    ) as SQL;

  /** The admin's effective permission keys, in any scope: what `maskFor` is given. */
  const permissionsOf = async (adminId: string): Promise<ReadonlySet<string>> =>
    new Set(
      (
        await database.db.execute<{ permission_key: string }>(sql`
          SELECT DISTINCT permission_key FROM v_admin_effective_permissions
          WHERE admin_id = ${adminId}`)
      ).map((row) => row.permission_key),
    );

  /** The payload with the executor's masked fields replaced, for this reader. */
  const maskRow = (row: ApprovalRow, reader: ReadonlySet<string>): ApprovalRow => {
    const hidden = registry.get(row.action)?.maskFor?.(reader) ?? [];
    if (hidden.length === 0) return row;
    return {
      ...row,
      payload: {
        before: maskFields(row.payload.before, hidden),
        after: maskFields(row.payload.after, hidden),
      },
    };
  };

  /** Actions this admin may never decide, by their executors' `mayDecide`. */
  const refusedActions = async (adminId: string): Promise<string[]> => {
    const restricted = registry
      .actions()
      .map((action) => registry.get(action))
      .filter((executor): executor is ApprovalExecutor => Boolean(executor?.mayDecide));
    if (restricted.length === 0) return [];
    return database.db.transaction(async (tx) => {
      const refused: string[] = [];
      for (const executor of restricted) {
        if (!(await executor.mayDecide?.(tx, adminId))) refused.push(executor.action);
      }
      return refused;
    });
  };

  /** Waiting for this admin; an action whose `mayDecide` refuses them is not (rule 43). */
  const waitingConditions = async (adminId: string): Promise<SQL> => {
    const refused = await refusedActions(adminId);
    return (
      refused.length > 0
        ? and(waitingFor(adminId, now()), notInArray(adminApprovals.action, refused))
        : waitingFor(adminId, now())
    ) as SQL;
  };

  /** `GET /approvals/count?tab=waiting` (GAP-MOD01-48): the same set as the waiting tab. */
  const count = async (adminId: string, _tab: 'waiting'): Promise<number> => {
    const [row] = await database.db
      .select({ count: sql<number>`count(*)::int` })
      .from(adminApprovals)
      .where(await waitingConditions(adminId));
    return row?.count ?? 0;
  };

  /** `GET /approvals`: waiting for me, my requests, or all (`approvals.read`). */
  const list = async (
    adminId: string,
    query: { limit: number; cursor?: string; sort: string },
    filter: ApprovalListFilter,
  ): Promise<(ListPage & { items: ApprovalRow[] }) | Refusal> => {
    if (filter.tab === 'all' && !(await holds(adminId, READ_PERMISSION))) {
      return { ok: false, code: 'permission', details: { permission: READ_PERMISSION } };
    }
    const page = approvalList.plan(query);
    const conditions: (SQL | undefined)[] = [page.where];
    if (filter.tab === 'mine') conditions.push(eq(adminApprovals.requestedBy, adminId));
    if (filter.tab === 'waiting') conditions.push(await waitingConditions(adminId));
    if (filter.status) conditions.push(eq(adminApprovals.status, filter.status));
    if (filter.permissionKey)
      conditions.push(eq(adminApprovals.permissionKey, filter.permissionKey));
    if (filter.requesterId) conditions.push(eq(adminApprovals.requestedBy, filter.requesterId));
    if (filter.targetType) conditions.push(eq(adminApprovals.targetType, filter.targetType));
    if (filter.from) conditions.push(gte(adminApprovals.requestedAt, filter.from));
    if (filter.to) conditions.push(lt(adminApprovals.requestedAt, filter.to));
    const rows = await database.db
      .select({ ...columns, cursor_key: page.key })
      .from(adminApprovals)
      .where(and(...conditions))
      .orderBy(...page.orderBy)
      .limit(page.fetch);
    const reader = await permissionsOf(adminId);
    return page.toResponse(rows, ({ cursor_key: _key, ...row }) =>
      maskRow(row as ApprovalRow, reader),
    );
  };

  /**
   * `GET /approvals/:id`: the requester, a holder of `approvals.read`, or an
   * admin who may decide it. Anyone else: 404.
   */
  const get = async (adminId: string, approvalId: string): Promise<ApprovalDetail | Refusal> => {
    const [row] = (await database.db
      .select(columns)
      .from(adminApprovals)
      .where(eq(adminApprovals.id, approvalId))
      .limit(1)) as ApprovalRow[];
    if (!row) return { ok: false, code: 'not_found' };
    const executor = registry.get(row.action);
    const change = executor?.parse(row.payload.after) ?? null;
    const { visible, current, refusal } = await database.db.transaction(async (tx) => {
      const decider =
        executor !== undefined &&
        change !== null &&
        row.approverId !== null &&
        row.approverId !== adminId
          ? false
          : executor !== undefined &&
            change !== null &&
            (await mayDecide(tx, adminId, row, executor, change)) === null;
      const shown =
        row.requestedBy === adminId || decider || (await holds(adminId, READ_PERMISSION, tx));
      return {
        visible: shown,
        current:
          shown && executor && change ? await executor.current(tx, row.targetId, change) : null,
        refusal: shown ? await decisionFor(tx, adminId, row, executor, change) : null,
      };
    });
    if (!visible) return { ok: false, code: 'not_found' };
    // Through `idx_audit_target`: the approval's own rows and the target's rows that carry its
    // id, from the moment of the request (the same transaction clock as its first row).
    const audit = await database.db
      .select({
        id: sql<string>`(${adminAuditLog.id})::text`,
        action: adminAuditLog.action,
        adminId: adminAuditLog.adminId,
        createdAt: adminAuditLog.createdAt,
      })
      .from(adminAuditLog)
      .where(
        and(
          eq(adminAuditLog.approvalId, approvalId),
          gte(adminAuditLog.createdAt, row.requestedAt),
          or(
            and(
              eq(adminAuditLog.targetType, 'admin_approval'),
              eq(adminAuditLog.targetId, approvalId),
            ),
            and(
              eq(adminAuditLog.targetType, row.targetType),
              row.targetId === null
                ? isNull(adminAuditLog.targetId)
                : eq(adminAuditLog.targetId, row.targetId),
            ),
          ),
        ),
      )
      .orderBy(asc(adminAuditLog.createdAt), asc(adminAuditLog.id));
    const reader = await permissionsOf(adminId);
    const hidden = executor?.maskFor?.(reader) ?? [];
    return {
      ...maskRow(row, reader),
      current: current && maskFields(current, hidden),
      audit,
      refusal,
    };
  };

  type Decided = { ok: true; approval: ApprovalRow } | Refusal;
  const afterCommit = async (result: Decided): Promise<Decided> => {
    if (result.ok) await announce(result.approval);
    return result;
  };

  return {
    requestInTx,
    request: async (...args: Parameters<typeof request>) => {
      const result = await request(...args);
      if (result.ok) {
        const executor = executorOf(args[1].action);
        await announce({
          id: result.approvalId,
          permissionKey: executor.permissionKey,
          status: 'pending',
        });
      }
      return result;
    },
    approve: async (...args: Parameters<typeof approve>) => {
      const result = await approve(...args);
      // A provider failure committed the request as `failed`: that is news too.
      if (!result.ok && result.failedRow) await announce(result.failedRow);
      if (!result.ok) {
        const { failedRow: _row, ...refusal } = result;
        return refusal as Refusal;
      }
      return afterCommit(result);
    },
    reject: async (...args: Parameters<typeof reject>) => afterCommit(await reject(...args)),
    cancel: async (...args: Parameters<typeof cancel>) => afterCommit(await cancel(...args)),
    list,
    count,
    get,
  };
};

export type ApprovalEngine = ReturnType<typeof createApprovalEngine>;
