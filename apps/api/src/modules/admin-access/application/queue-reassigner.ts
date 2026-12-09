import type { Tx } from '@1minitman/db';

// The `QueueReassigner` port (MOD-01 rule 41, [ADM A08]; MOD-01-API-08, TRX-120). When an admin
// is deactivated, the work they hold goes back to its queue, or to an admin the requester picked:
// claimed moderation cases, assigned support tickets, safety escalations and contact submissions.
// MOD-01 owns none of those tables. Each module that creates a queue table registers one
// reassigner for it as it is built (GAP-MOD01-31); deactivation calls every one of them, in the
// transaction that deactivates, and audits each result as `admin.queue.reassign`.

export interface QueueReassignment {
  /** The admin who is leaving. */
  adminId: string;
  /** Where the work goes: an active admin, or null for the queue itself. */
  reassignTo: string | null;
  /** The deactivation's approval, for the reassigner's own audit trail. */
  approvalId: string;
}

export interface QueueReassigner {
  /** The kind of work, e.g. `moderation_case`: one reassigner per kind. */
  kind: string;
  /**
   * Moves the leaver's open work, in `tx`, and answers how many items moved. Idempotent: a
   * second call for the same admin finds nothing left and answers 0.
   */
  reassign(tx: Tx, input: QueueReassignment): Promise<number>;
}

/** Thrown at start-up when two reassigners claim one kind. */
export class QueueReassignerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueReassignerError';
  }
}

export interface QueueReassigners {
  /** Adds a reassigner; a second one for the same kind throws. Modules call it as they mount. */
  register(reassigner: QueueReassigner): void;
  /** The registered kinds, sorted. */
  kinds(): string[];
  /** Calls every reassigner, in kind order; the counts by kind. */
  reassignAll(tx: Tx, input: QueueReassignment): Promise<{ kind: string; count: number }[]>;
}

export const createQueueReassigners = (): QueueReassigners => {
  const reassigners = new Map<string, QueueReassigner>();
  return {
    register(reassigner) {
      if (reassigners.has(reassigner.kind)) {
        throw new QueueReassignerError(`a reassigner for ${reassigner.kind} is already registered`);
      }
      reassigners.set(reassigner.kind, reassigner);
    },
    kinds: () => [...reassigners.keys()].sort(),
    async reassignAll(tx, input) {
      const results: { kind: string; count: number }[] = [];
      for (const kind of [...reassigners.keys()].sort()) {
        const count = await reassigners.get(kind)!.reassign(tx, input);
        results.push({ kind, count });
      }
      return results;
    },
  };
};
