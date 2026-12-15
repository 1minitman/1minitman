import { sql } from 'drizzle-orm';
import { MessagingGuardError } from './messaging';
import type { ConversationClosedReason } from './schema/messaging';
import type { Tx } from './transactions';

// The one close path for a conversation (MOD-08-API-09, P-0453, TRX-266; migration 0091): typed
// wrappers of close_conversation() and unhide_conversation(), and the read of the conversations an
// unmatch closed. A refusal is returned by name; the 0007 actor guard throws MessagingGuardError;
// anything else is thrown as it came.

const pgError = (error: unknown): { code: string; message: string } | null => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, message: typeof message === 'string' ? message : '' };
    }
  }
  return null;
};

/** The guard's two refusals become MessagingGuardError; the rest are named or rethrown. */
const named = <R extends string>(error: unknown, names: Record<string, R>): R => {
  const pg = pgError(error);
  if (pg?.code === '42501' && pg.message === 'actor mismatch')
    throw new MessagingGuardError('actor_mismatch', { cause: error });
  if (pg?.code === '42501' && pg.message === 'member context required')
    throw new MessagingGuardError('member_context_required', { cause: error });
  const refusal = pg ? names[`${pg.code} ${pg.message}`] : undefined;
  if (refusal === undefined) throw error;
  return refusal;
};

export interface CloseConversationInput {
  conversationId: string;
  reason: ConversationClosedReason;
  /**
   * The member closing (the access token's subject, never a request value) or, for the worker,
   * the member whose action this is: for `blocked`, the blocker.
   */
  actorId: string;
}

export type CloseConversationRefusal =
  /** No such conversation (P0002). */
  | 'not_found'
  /** A member closing a conversation that is not theirs (42501). */
  | 'not_participant'
  /** A member giving a reason other than `blocked` (42501). */
  | 'reason_not_allowed'
  /** `blocked` without the actor's active block on the other member (55000). */
  | 'not_blocked';

export type CloseConversationResult =
  | {
      ok: true;
      userA: string;
      userB: string;
      /** False when the conversation was already closed or only hidden (block undo window). */
      closed: boolean;
    }
  | { ok: false; refusal: CloseConversationRefusal };

const CLOSE_REFUSALS: Record<string, CloseConversationRefusal> = {
  'P0002 not found': 'not_found',
  '42501 not a participant': 'not_participant',
  '42501 reason not allowed': 'reason_not_allowed',
  '55000 not blocked': 'not_blocked',
};

/**
 * `close_conversation(conversation, reason, actor)`: closed with its reason, hidden for both
 * members and both slots released; for `blocked` inside the block's undo window, only hidden
 * (TRX-004). In a member transaction only `blocked` is allowed.
 */
export const closeConversation = async (
  tx: Tx,
  input: CloseConversationInput,
): Promise<CloseConversationResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ o_user_a: string; o_user_b: string; o_closed: boolean }>(
        sql`SELECT o_user_a::text, o_user_b::text, o_closed
              FROM close_conversation(${input.conversationId}::uuid, ${input.reason},
                                      ${input.actorId}::uuid)`,
      ),
    );
    const row = rows[0]!;
    return { ok: true, userA: row.o_user_a, userB: row.o_user_b, closed: row.o_closed };
  } catch (error) {
    return { ok: false, refusal: named(error, CLOSE_REFUSALS) };
  }
};

export type UnhideConversationResult =
  { ok: true; changed: boolean } | { ok: false; refusal: 'not_found' | 'not_participant' };

/**
 * `unhide_conversation(conversation, actor)`: a block's Undo inside the window shows the open
 * conversation to both members again. Nothing changes for a closed conversation, a pair still
 * blocked, or (for a member) a block that was not undone from the toast.
 */
export const unhideConversation = async (
  tx: Tx,
  input: { conversationId: string; actorId: string },
): Promise<UnhideConversationResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ changed: boolean }>(
        sql`SELECT unhide_conversation(${input.conversationId}::uuid, ${input.actorId}::uuid) AS changed`,
      ),
    );
    return { ok: true, changed: rows[0]!.changed };
  } catch (error) {
    return {
      ok: false,
      refusal: named(error, {
        'P0002 not found': 'not_found',
        '42501 not a participant': 'not_participant',
      }),
    };
  }
};

export interface ClosedConversation {
  id: string;
  userA: string;
  userB: string;
}

/**
 * The conversations of a match that `unmatch()` closed in this transaction (closed `unmatched`
 * at this transaction's `now()`), for the `conversation.closed` frames. Empty when the match was
 * no longer active, so nothing was closed. Call after `unmatch()` in the same transaction.
 */
export const conversationsClosedByUnmatch = async (
  tx: Tx,
  matchId: string,
): Promise<ClosedConversation[]> => {
  const rows = await tx.execute<{ id: string; user_a: string; user_b: string }>(
    sql`SELECT id::text, user_a::text, user_b::text FROM conversations
         WHERE match_id = ${matchId}::uuid AND closed_reason = 'unmatched' AND closed_at = now()
         ORDER BY id`,
  );
  return rows.map((row) => ({ id: row.id, userA: row.user_a, userB: row.user_b }));
};
