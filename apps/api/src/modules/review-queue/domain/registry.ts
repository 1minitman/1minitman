// The review-queue registry (MOD-04-API-05, TRX-206; rulings R16 and R29). Every review queue
// keeps its cases in `moderation_cases`; a queue is a named set of case kinds under one
// permission. A13 registers its two media queues here; A12 (MOD-06) and A14 (MOD-09) register
// theirs as they are built, and reuse the claim rules and the one stale-claim release job.
//
// A queue's key is also the value an admin's `queue` scope names (`admin_user_roles.scope_value`
// with `scope_kind = 'queue'`): for a case queue, the case kind.

export interface QueueDefinition {
  /** The queue's name, and the `queue` scope value that selects it. */
  key: string;
  /** The `case_kind_t` values whose cases it holds; none for a queue with no cases (prompts). */
  caseKinds: readonly string[];
  /** The `admin_permissions.key` a reviewer holds to work it. */
  permission: string;
}

export class QueueRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueRegistryError';
  }
}

export interface QueueRegistry {
  /** Adds a queue; a second queue with the same key or case kind throws at start-up. */
  register(queue: QueueDefinition): void;
  byKey(key: string): QueueDefinition | undefined;
  /** The queue a case kind belongs to. */
  byCaseKind(kind: string): QueueDefinition | undefined;
  /** Every queue, by key. */
  all(): QueueDefinition[];
}

export const createQueueRegistry = (): QueueRegistry => {
  const queues = new Map<string, QueueDefinition>();
  const kinds = new Map<string, QueueDefinition>();
  return {
    register(queue) {
      if (queues.has(queue.key)) {
        throw new QueueRegistryError(`queue ${queue.key} is already registered`);
      }
      for (const kind of queue.caseKinds) {
        const owner = kinds.get(kind);
        if (owner)
          throw new QueueRegistryError(`case kind ${kind} already belongs to ${owner.key}`);
      }
      queues.set(queue.key, queue);
      for (const kind of queue.caseKinds) kinds.set(kind, queue);
    },
    byKey: (key) => queues.get(key),
    byCaseKind: (kind) => kinds.get(kind),
    all: () => [...queues.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
};
