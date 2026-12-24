import type { Tx } from '@1minitman/db';

// MOD-07 plan §4.3 rule 3 [UF §7.2]: a refused Like or Somewhat (the member has no Black Badge)
// is stored as a pending action (gate `black_badge`) in the reaction's own transaction and
// replayed after approval (GAP-MOD07-18, closed by P-0776, TRX-551). The store is MOD-06's
// (`capturePendingAction`); `pendingActionCaptureVia` adapts it, so this module does not depend
// on MOD-06's internals and the composition root wires the two.

export interface PendingReaction {
  memberId: string;
  kind: 'like' | 'somewhat';
  targetId: string;
  surface: string;
  clientReactionId: string;
}

export interface PendingActionCapture {
  /** Runs in the reaction's transaction; a rejection rolls the request back. */
  capture(tx: Tx, action: PendingReaction): Promise<void>;
}

/** MOD-06's store, as `capturePendingAction(tx, memberId, action)` takes it (TRX-220). */
export type PendingActionStore = (
  tx: Tx,
  memberId: string,
  action: { kind: 'like' | 'somewhat'; target_user_id: string; gate: 'black_badge' },
) => Promise<void>;

/** The reaction's pending action, stored by MOD-06 under the Black Badge gate. */
export const pendingActionCaptureVia = (store: PendingActionStore): PendingActionCapture => ({
  capture: (tx, action) =>
    store(tx, action.memberId, {
      kind: action.kind,
      target_user_id: action.targetId,
      gate: 'black_badge',
    }),
});
