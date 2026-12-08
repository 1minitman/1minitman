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
 * Served as stored, to everyone who may open the request (`GET /approvals/:id`). An executor
 * whose touched fields hold personal data must not be registered until the detail masks them.
 */
export interface ApprovalPayload {
  before: ApprovalFields;
  after: ApprovalFields;
}

/** What `execute` returns: the target's row before and after, for the audit row of the verb. */
export interface ApprovalExecution {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  /** Fields of the target table known to hold no personal data (rule 37). */
  plain?: readonly string[];
}

export interface ApprovalExecutor<Change extends ApprovalFields = ApprovalFields> {
  /**
   * The audited verb of the change, e.g. `role.update`. The request is audited as
   * `<action>.request` and the execution as `<action>`, both with the approval's id
   * ([ADM App. E]). One executor per action.
   */
  action: string;
  /** The `admin_permissions.key` the action needs; the approver must hold it too (rule 33). */
  permissionKey: string;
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
   */
  execute(
    tx: Tx,
    input: { approvalId: string; targetId: string | null; change: Change },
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
