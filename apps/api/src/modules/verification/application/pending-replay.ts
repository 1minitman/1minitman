import type { Tx } from '@1minitman/db';
// The port MOD-07 implements to replay a gated action after approval (MOD-06-API-08, P-0417,
// TRX-229; plan §4.3 rule 22). MOD-07 registers one replayer for `like` and `somewhat` that goes
// through its normal reaction path (`POST /v1/reactions`'s service) and passes `idempotencyKey` on
// as the reaction's client id, so a replay retried after a crash returns the first outcome.

export interface PendingActionToReplay {
  id: string;
  memberId: string;
  kind: string;
  targetUserId: string | null;
  targetRef: string | null;
}

/**
 * The replay's own transaction (P-1411, TRX-1186): a replayer given one writes on it (inside a
 * savepoint the caller holds) and hands its after-commit effects (caches, frames) to
 * `afterCommit`, so a replay never takes a second connection of the pool while the caller's
 * transaction holds one. Without it (a direct call), the replayer opens its own.
 */
export interface ReplayOn {
  tx: Tx;
  afterCommit(effect: () => Promise<void>): void;
}

/** `done`: the action ran. `dropped`: it cannot run any more (blocked pair, target gone). */
export type ReplayOutcome = 'done' | 'dropped';

export interface PendingActionReplayer {
  readonly kinds: readonly string[];
  /** Throws to leave the action open for the next attempt. */
  replay(
    action: PendingActionToReplay,
    options: { idempotencyKey: string; on?: ReplayOn },
  ): Promise<ReplayOutcome>;
}
