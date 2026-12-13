import {
  closeConversation,
  conversationsClosedByUnmatch,
  unmatch,
  withMemberTx,
  type Database,
} from '@1minitman/db';
import type { CloseStore } from '../application/close-ports';

// Unmatch and the one close path on PostgreSQL (MOD-08-API-09, P-0453). Each call runs in the
// member's transaction; the writes are migration 0091's functions, and what an unmatch closed is
// read back in the same transaction (closed at this transaction's now()).

export const postgresCloseStore = (database: Database): CloseStore => ({
  unmatch: (memberId, matchId) =>
    withMemberTx(database, memberId, async (tx) => {
      const result = await unmatch(tx, { matchId, userId: memberId });
      if (!result.ok) return result;
      return { ok: true, closed: await conversationsClosedByUnmatch(tx, matchId) };
    }),
  close: (input) => withMemberTx(database, input.actorId, (tx) => closeConversation(tx, input)),
});
