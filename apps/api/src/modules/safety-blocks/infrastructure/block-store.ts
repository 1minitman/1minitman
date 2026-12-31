import {
  blockMember,
  closeConversation,
  listMyBlocks,
  unblockMember,
  unhideConversation,
  withMemberTx,
  type ClosedConversation,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { BlockStore } from '../application/ports';

// Blocks on PostgreSQL (MOD-09-API-03, P-0484): migration 0099's functions and MOD-08's one close
// path (0091), each call in the member's own transaction, so a block and its hiding commit or fail
// together.

/** The pair's conversations closed as `blocked` in this transaction (by finalize_block()). */
const closedNow = async (tx: Tx, userA: string, userB: string): Promise<ClosedConversation[]> => {
  const rows = await tx.execute<{ id: string; user_a: string; user_b: string }>(
    sql`SELECT id::text, user_a::text, user_b::text FROM conversations
         WHERE user_a = ${userA}::uuid AND user_b = ${userB}::uuid
           AND closed_reason = 'blocked' AND closed_at = now()
         ORDER BY id`,
  );
  return rows.map((row) => ({ id: row.id, userA: row.user_a, userB: row.user_b }));
};

/**
 * P-1365: the pair's dates this transaction's finalize cancelled (`cancel_pair_dates()`), through
 * 0366's definer: the actor may no longer read them.
 */
const cancelledNow = async (tx: Tx, userA: string, userB: string): Promise<string[]> => {
  const rows = await tx.execute<{ meetup_id: string }>(
    sql`SELECT meetup_id::text AS meetup_id FROM meetup_pair_cancelled_now(${userA}::uuid, ${userB}::uuid)`,
  );
  return rows.map((row) => row.meetup_id);
};

export const postgresBlockStore = (database: Database): BlockStore => ({
  block: (input) =>
    withMemberTx(database, input.actorId, async (tx) => {
      const result = await blockMember(tx, input);
      if (!result.ok) return result;
      const closed: ClosedConversation[] = [];
      // A repeat leaves the live block as it is: its conversations were hidden by the first one,
      // and anything irreversible is finalize_block()'s alone.
      if (result.created) {
        for (const conversationId of result.conversationIds) {
          const close = await closeConversation(tx, {
            conversationId,
            reason: 'blocked',
            actorId: input.actorId,
          });
          if (!close.ok) throw new Error(`closeConversation refused: ${close.refusal}`);
          if (close.closed)
            closed.push({ id: conversationId, userA: close.userA, userB: close.userB });
        }
      }
      return {
        ok: true,
        blockId: result.blockId,
        undoUntil: result.undoUntil,
        created: result.created,
        closed,
      };
    }),

  unblock: (input) =>
    withMemberTx(database, input.actorId, async (tx) => {
      const result = await unblockMember(tx, input);
      if (!result.ok) return result;
      if (!result.changed) {
        return { ok: true, changed: false, via: result.via, closed: [], cancelledMeetups: [] };
      }
      if (result.via === 'undo_toast') {
        for (const conversationId of result.conversationIds) {
          const unhide = await unhideConversation(tx, { conversationId, actorId: input.actorId });
          if (!unhide.ok) throw new Error(`unhideConversation refused: ${unhide.refusal}`);
        }
        return { ok: true, changed: true, via: result.via, closed: [], cancelledMeetups: [] };
      }
      return {
        ok: true,
        changed: true,
        via: result.via,
        closed: await closedNow(tx, result.userA, result.userB),
        cancelledMeetups: await cancelledNow(tx, result.userA, result.userB),
      };
    }),

  list: (input) => withMemberTx(database, input.actorId, (tx) => listMyBlocks(tx, input)),
});
