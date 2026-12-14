import type { Tx } from '@1minitman/db';

// MOD-07 plan §4.3 rule 3 [UF §7.2]: a refused Like or Somewhat (the member has no Black Badge)
// is stored as a pending action (gate `black_badge`) and replayed after approval. The store is
// MOD-06's (`capturePendingAction`, #409); this port lets the reaction route capture in its own
// transaction without depending on that chain. Until the chains meet on develop the adapter is
// `noPendingActionCapture` (PLACEHOLDER, GAP-MOD07-18): the refusal still answers the same 403.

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

/** PLACEHOLDER (GAP-MOD07-18): captures nothing until wired to MOD-06's store. */
export const noPendingActionCapture: PendingActionCapture = {
  capture: () => Promise.resolve(),
};
