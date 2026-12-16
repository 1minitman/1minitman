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

/** `done`: the action ran. `dropped`: it cannot run any more (blocked pair, target gone). */
export type ReplayOutcome = 'done' | 'dropped';

export interface PendingActionReplayer {
  readonly kinds: readonly string[];
  /** Throws to leave the action open for the next attempt. */
  replay(
    action: PendingActionToReplay,
    options: { idempotencyKey: string },
  ): Promise<ReplayOutcome>;
}
