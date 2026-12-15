import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// Expiry writes shared by the worker's `intro.expire` and `dm.expire` (MOD-08-WRK-01 and -03,
// P-0440, P-0441, TRX-242, TRX-245) and MOD-08-API-04, so a system expiry and an API one leave
// the session, the match, the request and the conversation the same. Each runs in the caller's transaction and
// changes a row only from the state it expects, answering null when there was nothing to change.

/** The close reason of a conversation ended by an expiry (GAP-MOD08-20, migration 0072). */
export const EXPIRED_CLOSE_REASON = 'expired';

export interface ExpiredIntro {
  sessionId: string;
  matchId: string;
  userA: string;
  userB: string;
  /** The match's conversation closed with it, if one existed. */
  conversationId: string | null;
}

/**
 * Expires an intro session that is still waiting for its start or for its decision (plan §6
 * `intro.expire`; GAP-MOD08-05): `status` and `outcome` become `expired` in one write (so a late
 * `decide_intro()` returns `expired` and writes nothing), the match ends `intro_expired` by the
 * system (`ended_by` stays empty; no cooldown), and an open conversation of the match is closed `expired`.
 */
export const expireIntroSession = async (
  tx: Tx,
  sessionId: string,
): Promise<ExpiredIntro | null> => {
  const [session] = await tx.execute<{
    id: string;
    match_id: string;
    user_a: string;
    user_b: string;
  }>(sql`
    UPDATE intro_sessions SET status = 'expired', outcome = 'expired', updated_at = now(),
                              decided_announced_at = now()
     WHERE id = ${sessionId}::uuid AND status IN ('waiting', 'ended')
    RETURNING id::text AS id, match_id::text AS match_id, user_a::text AS user_a,
              user_b::text AS user_b`);
  if (!session) return null;
  await tx.execute(sql`
    UPDATE matches
       SET status = 'intro_expired', ended_at = now(), ended_reason = 'intro_expired',
           updated_at = now()
     WHERE id = ${session.match_id}::uuid AND status = 'active'`);
  const [conversation] = await tx.execute<{ id: string }>(sql`
    UPDATE conversations
       SET state = 'closed', closed_at = now(), closed_reason = ${EXPIRED_CLOSE_REASON},
           updated_at = now()
     WHERE match_id = ${session.match_id}::uuid AND state <> 'closed'
    RETURNING id::text AS id`);
  return {
    sessionId: session.id,
    matchId: session.match_id,
    userA: session.user_a,
    userB: session.user_b,
    conversationId: conversation?.id ?? null,
  };
};

/**
 * Claims the announcement of an intro session expired elsewhere (`unmatch()`, the block trigger;
 * 0081), once (migration 0083, TRX-256): sets `decided_announced_at` on an expired session not
 * yet announced and answers the pair, or null when it was announced already or is not expired.
 */
export const claimExpiredIntroAnnouncement = async (
  tx: Tx,
  sessionId: string,
): Promise<Omit<ExpiredIntro, 'conversationId'> | null> => {
  const [session] = await tx.execute<{
    id: string;
    match_id: string;
    user_a: string;
    user_b: string;
  }>(sql`
    UPDATE intro_sessions SET decided_announced_at = now()
     WHERE id = ${sessionId}::uuid AND status = 'expired' AND decided_announced_at IS NULL
    RETURNING id::text AS id, match_id::text AS match_id, user_a::text AS user_a,
              user_b::text AS user_b`);
  return session
    ? {
        sessionId: session.id,
        matchId: session.match_id,
        userA: session.user_a,
        userB: session.user_b,
      }
    : null;
};

export interface EndedIntro {
  sessionId: string;
  matchId: string;
  userA: string;
  userB: string;
  endedAt: string;
  decideBy: string;
}

const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * Closes a live, timed intro whose timer has run out ("time up"): `status` becomes `ended`, and
 * `decide_by` is set, when not set already, to `ends_at` plus the decision window.
 */
export const endLiveIntro = async (
  tx: Tx,
  sessionId: string,
  decisionWindowHours: number,
): Promise<EndedIntro | null> => {
  const [row] = await tx.execute<{
    id: string;
    match_id: string;
    user_a: string;
    user_b: string;
    ended_at: string;
    decide_by: string;
  }>(sql`
    UPDATE intro_sessions
       SET status = 'ended',
           decide_by = coalesce(decide_by, ends_at + make_interval(hours => ${decisionWindowHours})),
           updated_at = now()
     WHERE id = ${sessionId}::uuid AND status = 'live' AND NOT untimed AND ends_at IS NOT NULL
    RETURNING id::text AS id, match_id::text AS match_id, user_a::text AS user_a,
              user_b::text AS user_b, ${iso('ends_at')} AS ended_at, ${iso('decide_by')} AS decide_by`);
  return row
    ? {
        sessionId: row.id,
        matchId: row.match_id,
        userA: row.user_a,
        userB: row.user_b,
        endedAt: row.ended_at,
        decideBy: row.decide_by,
      }
    : null;
};

export interface ExpiredDmRequest {
  requestId: string;
  conversationId: string;
  senderId: string;
  recipientId: string;
  /** False when the conversation was no longer a request (already open or closed). */
  conversationClosed: boolean;
}

/**
 * Expires an unanswered Direct Spec or group DM request (plan §6 `dm.expire`): `pending` or
 * `filtered` becomes `expired`, and its conversation is closed `expired` while it is still a
 * request. A conversation holds one request at most (`dm_requests.conversation_id` is UNIQUE), so
 * the close never ends anyone else's thread; one already open or closed is left as it is.
 */
export const expireDmRequest = async (
  tx: Tx,
  requestId: string,
): Promise<ExpiredDmRequest | null> => {
  const [request] = await tx.execute<{
    id: string;
    conversation_id: string;
    sender_id: string;
    recipient_id: string;
  }>(sql`
    UPDATE dm_requests SET status = 'expired'
     WHERE id = ${requestId}::uuid AND status IN ('pending', 'filtered')
    RETURNING id::text AS id, conversation_id::text AS conversation_id,
              sender_id::text AS sender_id, recipient_id::text AS recipient_id`);
  if (!request) return null;
  const closed = await tx.execute<{ id: string }>(sql`
    UPDATE conversations
       SET state = 'closed', closed_at = now(), closed_reason = ${EXPIRED_CLOSE_REASON},
           updated_at = now()
     WHERE id = ${request.conversation_id}::uuid AND state = 'request'
    RETURNING id`);
  return {
    requestId: request.id,
    conversationId: request.conversation_id,
    senderId: request.sender_id,
    recipientId: request.recipient_id,
    conversationClosed: closed.length > 0,
  };
};
