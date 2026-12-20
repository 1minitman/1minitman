import type { ProblemCode } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import type { ScopeTarget } from '../domain/scope';

// The executor registry of the approval engine (MOD-01-API-06, rules 7 and 32–36; [ADM A06]).
// A module whose action needs four eyes (`admin_permissions.requires_approval`) registers one
// executor for it. The engine stores the request, checks who may decide it, re-validates the
// target and calls `execute` exactly once per successful approval; the executor only knows its
// own table.

/** The fields of the target that a change touches: their values now, or as the change sets them. */
export type ApprovalFields = Record<string, unknown>;

/**
 * What an `admin_approvals.payload` holds: the touched fields of the target as they were when the
 * request was made, and as the change sets them (coordinator's decision, 8 Dec 2026). Approval
 * compares `before` with the target now and refuses on any difference (rule 34); the console's
 * diff shows `before`, `after` and the live values.
 *
 * Served to everyone who may open the request (`GET /approvals`, `GET /approvals/:id`), with the
 * fields the executor's `maskFor` names shown as `[masked]` to readers who lack the permission.
 */
export interface ApprovalPayload {
  before: ApprovalFields;
  after: ApprovalFields;
}

/**
 * One further audit row an executor writes in the change's transaction (a port of the audit
 * writer's entry: the fields an executor needs).
 */
export interface ApprovalAuditEntry {
  action: string;
  targetType: string;
  targetId?: string;
  approvalId?: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** Fields known to hold no personal data (rule 37); every other value is masked. */
  plain?: readonly string[];
}

export type ApprovalAuditFn = (entry: ApprovalAuditEntry) => Promise<unknown>;

/** What `execute` returns: the target's row before and after, for the audit row of the verb. */
export interface ApprovalExecution {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  /** Fields of the target table known to hold no personal data (rule 37). */
  plain?: readonly string[];
  /**
   * The key of the row the change created, for an action that creates its target (the request
   * had no `targetId`): the engine writes it to `admin_approvals.target_id` and to the action's
   * audit row, so the request names what it made (GAP-MOD01-56). Ignored when the request has a
   * target.
   */
  createdId?: string;
  /**
   * Runs once the change has committed, never inside it: news for other processes, such as
   * `session.revoked` to the tabs of an admin whose sessions the change ended (PostgreSQL first,
   * then pub/sub, [TR §4.2]). Its failure is swallowed: the change stands.
   */
  afterCommit?: () => Promise<void>;
}

/** A refusal of an executor's own rule: the problem code and its extension members. */
export interface ApprovalCheckRefusal {
  code: ProblemCode;
  details?: Record<string, unknown>;
}

/**
 * One executor per approvable action. Choosing the target and the touched fields is the design
 * decision; the A05 executors (`rbac-executors.ts`) set the pattern for every module
 * (coordinator, 8 Dec 2026, TRX-115):
 *
 * - **A change to a row** (role update): target `<table>/<row id>`; touched fields are the
 *   columns the change sets, and nothing else.
 * - **A set owned by a row** (role permissions): target the owning row; the touched field is the
 *   whole set, sorted, so any edit to it in between refuses approval.
 * - **A new row under a parent** (grant to an admin): target the parent (`admin_user/<id>`); the
 *   touched field is the parent's live children of that kind, so a grant made in between refuses.
 * - **A new row with no parent** (role create, clone): no target, `current` is `{}`; a clash
 *   found at execution (a key taken in between) throws a `ProblemError` (409 `duplicate`).
 *
 * Revoke and extend of a grant are changes to a row: `admin_user_role/<id>`, touching
 * `revoked_at` and `expires_at`.
 */
export interface ApprovalExecutor<Change extends ApprovalFields = ApprovalFields> {
  /**
   * The audited verb of the change, e.g. `role.update`. The request is audited as
   * `<action>.request` and the execution as `<action>`, both with the approval's id
   * ([ADM App. E]). One executor per action.
   */
  action: string;
  /** The `admin_permissions.key` the action needs; the approver must hold it too (rule 33). */
  permissionKey: string;
  /**
   * Permissions this change needs beyond `permissionKey`, which the approver must also hold in
   * the target's scope, checked as `permissionKey` is (rule 33): e.g. `users.ban` for a duplicate
   * closed as ban evasion (GAP-MOD05-21). Only what the stored change shows; none by default.
   */
  alsoNeeds?(change: Change): readonly string[];
  /** `admin_approvals.target_type`, e.g. `admin_role`. */
  targetType: string;
  /** The change as the route received it, checked again from the stored payload; null if invalid. */
  parse(change: unknown): Change | null;
  /**
   * The fields `change` touches, as they are now in the target; null when the target does not
   * exist. An action that creates its target (no `targetId`) returns `{}`. Only those fields: an
   * edit to another field of the target does not block approval.
   *
   * **Lock what you read** (`SELECT … FOR UPDATE`): on approval, the comparison with `before`
   * and the change run in one transaction, and only a lock keeps another writer out between
   * them (rule 34). `tx` already holds the approval row locked.
   */
  current(tx: Tx, targetId: string | null, change: Change): Promise<ApprovalFields | null>;
  /**
   * The action's own rules that the state of the database decides (a holder limit, a key
   * already taken): run when the request is made, and again when it is approved, just before
   * the change. A refusal changes nothing: the request is refused, or stays as it was.
   */
  check?(tx: Tx, targetId: string | null, change: Change): Promise<ApprovalCheckRefusal | null>;
  /**
   * True when `adminId` may take no part in this change, neither asking nor deciding, beyond
   * rule 32: e.g. their own grants, or the permissions of a role they hold (MOD-01 rule 28).
   * Asking answers 403 `permission`; deciding answers 403 `permission`, after the scope check.
   */
  barred?(tx: Tx, adminId: string, targetId: string | null, change: Change): Promise<boolean>;
  /**
   * Who may decide, beyond holding the permissions (MOD-01-API-08, TRX-120): false when
   * `adminId` may not, e.g. an MFA reset is decided only by an active `super_admin` (rule 43).
   * It depends on the admin alone, not on the request, so the "waiting for me" list can ask it
   * once per action. Deciding answers 403 `permission`; naming such an approver is a field error.
   */
  mayDecide?(tx: Tx, adminId: string): Promise<boolean>;
  /**
   * Fields of the payload (and of the live values) that a reader with these effective
   * permissions sees only as `[masked]` (MOD-01-API-08, TRX-120): personal data in a request,
   * served to every admin who may open it, e.g. an invitee's e-mail to non-managers.
   */
  maskFor?(readerPermissions: ReadonlySet<string>): readonly string[];
  /**
   * Runs in the request's own transaction, once the approval row and its `.request` audit row
   * are written (MOD-01-API-09 (b), TRX-122): for a request that is itself a pending row the
   * owner can see, e.g. a trusted device waiting for approval. A throw undoes the request.
   */
  afterRequest?(
    tx: Tx,
    input: {
      approvalId: string;
      targetId: string | null;
      change: Change;
      requestedBy: string;
      audit: ApprovalAuditFn;
    },
  ): Promise<void>;
  /**
   * Runs in the transaction that rejects or cancels a pending request (TRX-122): it closes what
   * `afterRequest` made pending. Not run on expiry, nor when deactivation cancels a leaver's
   * requests (TRX-120), which ends their pending rows itself. Without it, nothing happens.
   */
  onClosed?(
    tx: Tx,
    input: {
      approvalId: string;
      targetId: string | null;
      status: 'rejected' | 'cancelled';
      note: string | null;
      closedBy: string;
      audit: ApprovalAuditFn;
    },
  ): Promise<void>;
  /** Where the target sits, for the approver's scope (rule 33). Global when omitted. */
  scopeOf?(tx: Tx, targetId: string | null, change: Change): Promise<ScopeTarget>;
  /**
   * Makes the change, in `tx`: the transaction that also writes the audit row of the verb and
   * marks the approval executed, so either all of it persists or none (rule 35).
   *
   * **Idempotent on `approvalId`.** A failed execution can be retried (`POST /approvals/:id/
   * approve` on a `failed` request), so an executor that calls a provider must pass the
   * approval id as the provider's idempotency key, and must treat "already done for this
   * approval" as success. A provider failure is thrown as a `ProblemError` (`provider_error`,
   * …): the engine rolls back this call only, marks the approval `failed` with the code as
   * `execution_error`, and answers that code. Any other error is a bug and rolls back the
   * decision too. A `failed` request has no time limit: it can be retried until someone
   * succeeds (its `expires_at` bounds only the decision, not the retry).
   *
   * During `execute` the approval row reads `approved`, on a retry too, so a table guarded by
   * `enforce_config_approval` accepts the write when the row names this approval in
   * `approval_id`, with `target_type` the table and `target_id` the key; that trigger then marks
   * the approval executed itself.
   *
   * `audit` writes further rows in the same transaction, for what the change does besides its
   * own verb (`admin.queue.reassign`, a cancelled request): give each the approval's id.
   */
  execute(
    tx: Tx,
    input: {
      approvalId: string;
      targetId: string | null;
      change: Change;
      requestedBy: string;
      audit: ApprovalAuditFn;
    },
  ): Promise<ApprovalExecution>;
}

/** Thrown at start-up when two executors claim one action. */
export class ApprovalRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalRegistryError';
  }
}

export interface ApprovalRegistry {
  /** Adds an executor; a second one for the same action throws. Modules call it as they mount. */
  register<Change extends ApprovalFields>(executor: ApprovalExecutor<Change>): void;
  get(action: string): ApprovalExecutor | undefined;
  actions(): string[];
}

export const createApprovalRegistry = (): ApprovalRegistry => {
  const executors = new Map<string, ApprovalExecutor>();
  return {
    register(executor) {
      if (executors.has(executor.action)) {
        throw new ApprovalRegistryError(`an executor for ${executor.action} is already registered`);
      }
      executors.set(executor.action, executor as unknown as ApprovalExecutor);
    },
    get: (action) => executors.get(action),
    actions: () => [...executors.keys()].sort(),
  };
};

/** JSON with object keys sorted, so equal values compare equal whatever their key order. */
const canonical = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
};

/** True when the target's touched fields are still what the request saw (rule 34). */
export const sameFields = (before: ApprovalFields, now: ApprovalFields | null): boolean =>
  now !== null && JSON.stringify(canonical(before)) === JSON.stringify(canonical(now));
