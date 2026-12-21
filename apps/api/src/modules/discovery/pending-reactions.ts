import type { Database } from '@1minitman/db';
import { capturePendingAction, postgresPendingReplay, type PendingReplay } from '../verification';
import {
  pendingActionCaptureVia,
  type PendingActionCapture,
} from './application/pending-action-capture';
import { reactionReplayer } from './application/reaction-replayer';
import type { Reactions } from './application/reactions';

// The one wiring of rule 3's pending reactions (P-0776, GAP-MOD07-18 and -19), used by `main.ts`
// and by the end-to-end test alike, so the test proves what the server runs: MOD-06's store
// captures a refused Like or Somewhat in the reaction's transaction, and MOD-06's pending replay
// runs it through MOD-07's live reaction path after approval. `pending-wiring.test.ts` holds
// `main.ts` to these two calls.

/** The reaction route's capture: MOD-06's `capturePendingAction` under the Black Badge gate. */
export const pendingReactionCapture = (): PendingActionCapture =>
  pendingActionCaptureVia(capturePendingAction);

/** MOD-06's pending replay with MOD-07's reaction replayer registered. */
export const pendingReactionReplay = (
  database: Database,
  reactions: Reactions,
  onError?: (error: unknown, actionId: string) => void,
): PendingReplay => postgresPendingReplay(database, [reactionReplayer(reactions)], onError);
