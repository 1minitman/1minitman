import { sql } from 'drizzle-orm';
import type {
  IntroDecision,
  IntroMessageKind,
  introMessages,
  IntroOutcome,
  SafetyVerdict,
} from './schema/messaging';
import type { Tx } from './transactions';

// MOD-08-DB-01: typed wrappers of the intro and chat functions of migrations 0001 and 0007
// (MOD-08 plan §3.1, §4.3 rules 6 and 19), and of `send_intro_message()` (migration 0074, rule 3).
// An intro decision is written only through `decide_intro()`, an unmatch only through `unmatch()`,
// an intro message through `send_intro_message()`. They run as definer with the 0007 actor
// guard: the member API calls them in `withMemberTx` with the acting member as `userId` (`senderId`); the
// worker calls them with no member context; the admin API holds no grant. Each wrapper runs in
// the caller's transaction, inside a savepoint, so a refusal comes back as a typed result and the
// caller's transaction stays usable. A guard refusal (a programming fault) is thrown as
// `MessagingGuardError`; anything unexpected is thrown as it came.

/** The SQLSTATE and message of a PostgreSQL error, through Drizzle's wrapper (`cause`). */
const pgError = (
  error: unknown,
): { code: string; message: string; constraint: string | undefined } | null => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, message, constraint_name } = e as {
      code?: unknown;
      message?: unknown;
      constraint_name?: unknown;
    };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return {
        code,
        message: typeof message === 'string' ? message : '',
        constraint: typeof constraint_name === 'string' ? constraint_name : undefined,
      };
    }
  }
  return null;
};

/**
 * The 0007 actor guard of `decide_intro()` and `unmatch()` refused the call (42501):
 * `actor_mismatch` (`userId` is not `app.user_id`) or `member_context_required` (the member API
 * login with no `app.user_id`). Never a member's input: the actor comes from the access token.
 */
export class MessagingGuardError extends Error {
  override readonly name = 'MessagingGuardError';
  constructor(
    readonly reason: 'actor_mismatch' | 'member_context_required',
    options?: { cause?: unknown },
  ) {
    super(`messaging call refused: ${reason}`, options);
  }
}

/**
 * Maps a failed call: throws the guard error, returns `not_participant` for the body's own
 * 42501 (no such row, or the member is not one of its pair), and rethrows anything else.
 */
const refusalOf = (error: unknown): 'not_participant' => {
  const pg = pgError(error);
  if (pg?.code === '42501') {
    if (pg.message === 'actor mismatch')
      throw new MessagingGuardError('actor_mismatch', { cause: error });
    if (pg.message === 'member context required')
      throw new MessagingGuardError('member_context_required', { cause: error });
    if (pg.message === 'not a participant') return 'not_participant';
  }
  throw error;
};

export interface DecideIntroInput {
  sessionId: string;
  /** The member deciding: the access token's subject, never a request value. */
  userId: string;
  decision: IntroDecision;
}

/**
 * What `decide_intro()` returned:
 * - `waiting`: this member kept and the other has not decided yet;
 * - `both_keep`: both kept; the match conversation and both participant rows were created and
 *   the intro messages marked kept (rule 6);
 * - `moved_on`: a member moved on; the match ended (`moved_on`) and both pair cooldowns were
 *   written for `discovery.pass_memory_days`;
 * - for a session already decided or expired, its stored outcome is returned and nothing is
 *   written: one of the above, `expired` or `skipped_to_chat`, or null for an expired session
 *   with no outcome recorded.
 */
export type DecideIntroOutcome = 'waiting' | IntroOutcome;

export type DecideIntroResult =
  | { ok: true; outcome: DecideIntroOutcome | null }
  /** No such session, or the member is not one of its pair (42501). Nothing was written. */
  | { ok: false; refusal: 'not_participant' };

/**
 * `decide_intro(p_session, p_user, p_decision)` [TR §8.2], MF3: records the member's blind,
 * final decision (a repeat is ignored, never an update: `trg_intro_decisions_final`), then
 * settles the intro when both have kept or either has moved on.
 */
export const decideIntro = async (tx: Tx, input: DecideIntroInput): Promise<DecideIntroResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ outcome: DecideIntroOutcome | null }>(sql`
        SELECT decide_intro(${input.sessionId}::uuid, ${input.userId}::uuid,
                            ${input.decision}::intro_decision_t) AS outcome`),
    );
    return { ok: true, outcome: rows[0]!.outcome };
  } catch (error) {
    return { ok: false, refusal: refusalOf(error) };
  }
};

export interface SendIntroMessageInput {
  sessionId: string;
  /** The member sending: the access token's subject, never a request value. */
  senderId: string;
  kind: IntroMessageKind;
  /** The text, for `kind` text; null for a voice note. */
  body: string | null;
  /** The sender's own `voice_intro` media asset, for `kind` voice; else null. */
  mediaId: string | null;
  durationMs: number | null;
  /** The API's safety filter verdict. A blocked message is never stored (rule 14). */
  safetyVerdict: Exclude<SafetyVerdict, 'blocked'>;
}

/**
 * Why `send_intro_message()` refused. Nothing was written.
 * - `not_participant`: no such session, or the sender is not one of its pair (42501);
 * - `not_live`: the session is not live or its match not active (55000), the API's 409
 *   `conversation_not_live`; also a pair with an active block (42501 'blocked', migration 0081),
 *   so a sender never learns they were blocked;
 * - `media_not_owned`: the media is not a `voice_intro` asset of the sender (42501);
 * - `already_sent`: the sender already sent their one intro message (23505, rule 3).
 */
export type SendIntroMessageRefusal =
  'not_participant' | 'not_live' | 'media_not_owned' | 'already_sent';

export type SendIntroMessageResult =
  { ok: true; message: IntroMessageRow } | { ok: false; refusal: SendIntroMessageRefusal };

/** The stored intro message, as `send_intro_message()` returned it. */
export type IntroMessageRow = typeof introMessages.$inferSelect;

const sendRefusalOf = (error: unknown): SendIntroMessageRefusal => {
  const pg = pgError(error);
  if (pg?.code === '55000' && pg.message === 'intro not live') return 'not_live';
  // A block reads as not live (TRX-254): the sender must never learn they were blocked.
  if (pg?.code === '42501' && pg.message === 'blocked') return 'not_live';
  if (pg?.code === '42501' && pg.message === 'media not owned') return 'media_not_owned';
  if (pg?.code === '23505' && pg.constraint === 'intro_messages_intro_session_id_sender_id_key')
    return 'already_sent';
  return refusalOf(error);
};

/**
 * `send_intro_message(...)` (migration 0074), POST /v1/intros/{id}/message [MOD-08 plan §4.1],
 * rule 3: writes the sender's one intro message in a live session, with the safety filter's
 * verdict; `delete_after` follows `intro.audio_retention_days`, `kept` is false and `transcript`
 * null until the moderation worker sets it. The actor guard throws `MessagingGuardError`; a
 * verdict outside clean and warned (22023) and anything else unexpected is thrown as it came.
 */
export const sendIntroMessage = async (
  tx: Tx,
  input: SendIntroMessageInput,
): Promise<SendIntroMessageResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        id: string;
        intro_session_id: string;
        sender_id: string;
        kind: IntroMessageKind;
        body: string | null;
        media_id: string | null;
        duration_ms: number | null;
        transcript: string | null;
        safety_verdict: SafetyVerdict;
        kept: boolean;
        delete_after: string | Date;
        created_at: string | Date;
      }>(sql`
        SELECT * FROM send_intro_message(${input.sessionId}::uuid, ${input.senderId}::uuid,
                                         ${input.kind}::prompt_answer_kind_t, ${input.body}::text,
                                         ${input.mediaId}::uuid, ${input.durationMs}::int,
                                         ${input.safetyVerdict}::safety_verdict_t)`),
    );
    const row = rows[0]!;
    return {
      ok: true,
      message: {
        id: row.id,
        introSessionId: row.intro_session_id,
        senderId: row.sender_id,
        kind: row.kind,
        body: row.body,
        mediaId: row.media_id,
        durationMs: row.duration_ms,
        transcript: row.transcript,
        safetyVerdict: row.safety_verdict,
        kept: row.kept,
        deleteAfter: new Date(row.delete_after),
        createdAt: new Date(row.created_at),
      },
    };
  } catch (error) {
    return { ok: false, refusal: sendRefusalOf(error) };
  }
};

export interface UnmatchInput {
  matchId: string;
  /** The member unmatching: the access token's subject, never a request value. */
  userId: string;
}

export type UnmatchResult =
  | { ok: true }
  /** No such match, or the member is not one of its pair (42501). Nothing was written. */
  | { ok: false; refusal: 'not_participant' };

/**
 * `unmatch(p_match, p_user)` [TR §8.2], rule 19: ends an active match (`unmatched`), closes its
 * live conversation (`closed_reason` `unmatched`), expires its waiting, live or ended intro
 * session (migration 0081) and writes the `unmatched` pair cooldown both
 * ways for `unmatch.cooldown_days`. A match that is no longer active is left as it is (`ok`).
 */
export const unmatch = async (tx: Tx, input: UnmatchInput): Promise<UnmatchResult> => {
  try {
    await tx.transaction((savepoint) =>
      savepoint.execute(sql`SELECT unmatch(${input.matchId}::uuid, ${input.userId}::uuid)`),
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, refusal: refusalOf(error) };
  }
};

/**
 * `is_blocked_pair(p_a, p_b)`: true while either member has an active block on the other
 * (definer, so a block placed by the other member counts too). Order does not matter.
 * The function checks its caller (migration 0071, TRX-243): in `withMemberTx` the member must be
 * `a` or `b`, else `MessagingGuardError('actor_mismatch')`; the member API login with no member
 * context gets `member_context_required`. The worker and admin logins call it with no context.
 */
export const isBlockedPair = async (tx: Tx, a: string, b: string): Promise<boolean> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ blocked: boolean }>(
        sql`SELECT is_blocked_pair(${a}::uuid, ${b}::uuid) AS blocked`,
      ),
    );
    return rows[0]!.blocked;
  } catch (error) {
    // Only the guard's two refusals are 42501 here; refusalOf throws them, and anything else.
    refusalOf(error);
    throw error;
  }
};

export interface OpenIntroInput {
  sessionId: string;
  /** The member opening: the access token's subject, never a request value. */
  userId: string;
  /** The other member has the intro open now (`intro:presence:*`, the API's to read). */
  otherPresent: boolean;
}

export type OpenIntroResult =
  | { ok: true; firstOpen: boolean; started: boolean }
  /** Decided (409 `already_decided`), or expired or past the start window (410 `expired`). */
  /** Blocked pair (404); match no longer active (410 `expired`); decided (409); expired (410). */
  | { ok: false; refusal: 'blocked' | 'match_ended' | 'already_decided' | 'expired' }
  /** No such session, or the member is not one of its pair (42501). Nothing was written. */
  | { ok: false; refusal: 'not_participant' };

/**
 * `open_intro(p_session, p_user, p_other_present)` (MOD-08-API-03, P-0446, TRX-247, migration
 * 0079), D6: sets the member's opened time once, and starts the timer once when both have opened
 * and the other is present (rules 1–2).
 */
export const openIntro = async (tx: Tx, input: OpenIntroInput): Promise<OpenIntroResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        outcome: 'ok' | 'blocked' | 'match_ended' | 'already_decided' | 'expired';
        first_open: boolean;
        started: boolean;
      }>(sql`
        SELECT outcome, first_open, started
          FROM open_intro(${input.sessionId}::uuid, ${input.userId}::uuid, ${input.otherPresent})`),
    );
    const row = rows[0]!;
    return row.outcome === 'ok'
      ? { ok: true, firstOpen: row.first_open, started: row.started }
      : { ok: false, refusal: row.outcome };
  } catch (error) {
    return { ok: false, refusal: refusalOf(error) };
  }
};

// ---- The intro skip (migration 0085, MOD-08-API-04, P-0448; TRX-258) ----

export interface SkipIntroInput {
  sessionId: string;
  /** The member skipping: the access token's subject, never a request value. */
  userId: string;
  /** The skipper's `chat.open_conversations`; null is unlimited. */
  slotLimit: number | null;
}

/**
 * What `skip_intro()` did. On `ok` the match conversation is open with both participant rows and
 * the skipper holds a slot; the intro is settled as `skipped_to_chat`. Otherwise nothing changed:
 * - `blocked`, `match_ended`, `expired`: the intro is no longer there (the API's 404);
 * - `already_decided`: decided, or the pair already has a live thread (409);
 * - `conversation_limit` (53400): the skipper has no slot left (403);
 * - `not_participant`: no such session, or not one of its pair (42501).
 */
export type SkipIntroResult =
  | { ok: true; conversationId: string }
  | {
      ok: false;
      refusal:
        | 'blocked'
        | 'match_ended'
        | 'expired'
        | 'already_decided'
        | 'conversation_limit'
        | 'not_participant';
    };

export const skipIntro = async (tx: Tx, input: SkipIntroInput): Promise<SkipIntroResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        outcome: 'skipped_to_chat' | 'blocked' | 'match_ended' | 'expired' | 'already_decided';
        conversation_id: string | null;
      }>(sql`
        SELECT outcome, conversation_id::text AS conversation_id
          FROM skip_intro(${input.sessionId}::uuid, ${input.userId}::uuid, ${input.slotLimit}::int)`),
    );
    const row = rows[0]!;
    return row.outcome === 'skipped_to_chat'
      ? { ok: true, conversationId: row.conversation_id! }
      : { ok: false, refusal: row.outcome };
  } catch (error) {
    const pg = pgError(error);
    if (pg?.code === '53400' && pg.message === 'conversation limit') {
      return { ok: false, refusal: 'conversation_limit' };
    }
    return { ok: false, refusal: refusalOf(error) };
  }
};

// ---- The chat send (migration 0084, MOD-08-API-06, P-0450; TRX-257) ----

/** The kinds a member sends through the chat send (date invites are MOD-13's, later). */
export type ChatSendKind = 'text' | 'voice' | 'image';

export interface SendMessageInput {
  conversationId: string;
  /** The member sending: the access token's subject, never a request value. */
  senderId: string;
  clientMsgId: string;
  kind: ChatSendKind;
  body: string | null;
  replyTo: string | null;
  effectKey: string | null;
  /** The sender's own chat media, in attachment order. */
  mediaIds: string[];
  /** The API's safety filter verdict. A blocked message is never stored (rule 14). */
  safetyVerdict: Exclude<SafetyVerdict, 'blocked'>;
  safetyFlags: string[];
  /** The sender's `chat.open_conversations`; null when unlimited. */
  slotLimit: number | null;
}

/**
 * Why `send_message()` refused. Nothing was written.
 * - `not_participant` (42501): no such conversation, or the sender has no row in it;
 * - `not_live` (55000): not open, read-only or hidden for the sender, or the pair is blocked;
 * - `conversation_limit` (53400): a new thread with no slot left;
 * - `restricted` (42501): a new thread while restricted from new conversations;
 * - `client_id_reused`, `reply_not_found`, `effect_not_allowed`, `media_not_usable`,
 *   `too_many_images`, `voice_too_long` (22023): the request's own fault.
 */
export type SendMessageRefusal =
  | 'not_participant'
  | 'not_live'
  | 'conversation_limit'
  | 'restricted'
  | 'client_id_reused'
  | 'reply_not_found'
  | 'effect_not_allowed'
  | 'media_not_usable'
  | 'too_many_images'
  | 'voice_too_long';

export type SendMessageResult =
  | { ok: true; replayed: boolean; messageId: string; createdAt: Date }
  | { ok: false; refusal: SendMessageRefusal };

const INPUT_REFUSALS: Record<string, SendMessageRefusal> = {
  'client id reused': 'client_id_reused',
  'reply not found': 'reply_not_found',
  'effect not allowed': 'effect_not_allowed',
  'media not usable': 'media_not_usable',
  'too many images': 'too_many_images',
  'voice too long': 'voice_too_long',
};

const sendMessageRefusalOf = (error: unknown): SendMessageRefusal => {
  const pg = pgError(error);
  if (pg?.code === '55000' && pg.message === 'not live') return 'not_live';
  if (pg?.code === '53400' && pg.message === 'conversation limit') return 'conversation_limit';
  if (pg?.code === '42501' && pg.message === 'restricted') return 'restricted';
  const input = pg?.code === '22023' ? INPUT_REFUSALS[pg.message] : undefined;
  if (input) return input;
  return refusalOf(error);
};

/** A uuid[] literal for the query (drizzle would spread a JS array into a list). */
const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;
const textArray = (values: string[]) =>
  `{${values.map((v) => `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`).join(',')}}`;

/**
 * `send_message(...)` (migration 0084), POST /v1/conversations/{id}/messages [MOD-08 plan §4.1]:
 * the idempotency key, the re-checks, the slot, the message, its attachments and what moves with
 * it, in one call. A repeat of the client id returns the original (`replayed`). The actor guard
 * throws `MessagingGuardError`; anything unexpected is thrown as it came.
 */
export const sendMessage = async (tx: Tx, input: SendMessageInput): Promise<SendMessageResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_replayed: boolean;
        o_message_id: string;
        o_created_at: string | Date;
      }>(sql`
        SELECT * FROM send_message(${input.conversationId}::uuid, ${input.senderId}::uuid,
                                   ${input.clientMsgId}::uuid, ${input.kind}::message_kind_t,
                                   ${input.body}::text, ${input.replyTo}::uuid,
                                   ${input.effectKey}::text, ${uuidArray(input.mediaIds)}::uuid[],
                                   ${input.safetyVerdict}::safety_verdict_t,
                                   ${textArray(input.safetyFlags)}::text[], ${input.slotLimit}::int)`),
    );
    const row = rows[0]!;
    return {
      ok: true,
      replayed: row.o_replayed,
      messageId: row.o_message_id,
      createdAt: new Date(row.o_created_at),
    };
  } catch (error) {
    return { ok: false, refusal: sendMessageRefusalOf(error) };
  }
};

export type MessageFailureReason =
  'safety_filter' | 'conversation_limit' | 'restricted' | 'rate_limited';

export interface RecordMessageFailureInput {
  senderId: string;
  conversationId: string | null;
  clientMsgId: string;
  reason: MessageFailureReason;
  ruleIds: string[];
  /** The body's 32-byte SHA-256, never the body (rule 15); null with no body. */
  bodyHash: Uint8Array | null;
}

/**
 * `record_message_failure(...)` (migration 0084): the ES6 failure row (rule 15); a repeat of the
 * client id raises its retry count. Returns false when the sender is not in the conversation.
 */
export const recordMessageFailure = async (
  tx: Tx,
  input: RecordMessageFailureInput,
): Promise<boolean> => {
  try {
    const hash = input.bodyHash ? Buffer.from(input.bodyHash).toString('hex') : null;
    await tx.transaction((savepoint) =>
      savepoint.execute(sql`
        SELECT record_message_failure(${input.senderId}::uuid, ${input.conversationId}::uuid,
                                      ${input.clientMsgId}::uuid, ${input.reason}::send_failure_t,
                                      ${uuidArray(input.ruleIds)}::uuid[], decode(${hash}::text, 'hex'))`),
    );
    return true;
  } catch (error) {
    refusalOf(error);
    return false;
  }
};

// ---- Delete and read marking (migration 0087, MOD-08-API-07, P-0451; TRX-262) ----

export type DeleteMessageResult =
  /** `deleted` false: it was already deleted (a repeat changes nothing). */
  | { ok: true; deleted: boolean; conversationId: string; deletedAt: Date }
  /** No such message, or not the member's own in a thread of theirs (42501). */
  | { ok: false; refusal: 'not_the_sender' }
  /**
   * Migration 0301 (P-1032, TRX-808): the pair is blocked, the conversation closed, or the member
   * has hidden it (55000 'not live', as `send_message()` answers there).
   */
  | { ok: false; refusal: 'not_live' };

/**
 * `delete_message(message, member)` (migration 0087), DELETE /v1/messages/{id}: deleted_at set
 * once, the preview cleared when it was the last message, the other member's unread count lowered.
 */
export const deleteMessage = async (
  tx: Tx,
  input: { messageId: string; userId: string },
): Promise<DeleteMessageResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_deleted: boolean;
        o_conversation_id: string;
        o_deleted_at: string | Date;
      }>(sql`SELECT * FROM delete_message(${input.messageId}::uuid, ${input.userId}::uuid)`),
    );
    const row = rows[0]!;
    return {
      ok: true,
      deleted: row.o_deleted,
      conversationId: row.o_conversation_id,
      deletedAt: new Date(row.o_deleted_at),
    };
  } catch (error) {
    const pg = pgError(error);
    if (pg?.code === '42501' && pg.message === 'not the sender') {
      return { ok: false, refusal: 'not_the_sender' };
    }
    if (pg?.code === '55000' && pg.message === 'not live')
      return { ok: false, refusal: 'not_live' };
    refusalOf(error);
    throw error;
  }
};

export type MarkReadResult =
  | { ok: true; moved: boolean; lastReadMessageId: string; lastReadAt: Date }
  | { ok: false; refusal: 'not_participant' | 'message_not_in_conversation' };

/**
 * `mark_read(conversation, member, message)` (migration 0087), POST /v1/conversations/{id}/read:
 * the read position moves only forward; the unread count is recounted.
 */
export const markRead = async (
  tx: Tx,
  input: { conversationId: string; userId: string; messageId: string },
): Promise<MarkReadResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_moved: boolean;
        o_last_read_message_id: string;
        o_last_read_at: string | Date;
      }>(sql`
        SELECT * FROM mark_read(${input.conversationId}::uuid, ${input.userId}::uuid,
                                ${input.messageId}::uuid)`),
    );
    const row = rows[0]!;
    return {
      ok: true,
      moved: row.o_moved,
      lastReadMessageId: row.o_last_read_message_id,
      lastReadAt: new Date(row.o_last_read_at),
    };
  } catch (error) {
    const pg = pgError(error);
    if (pg?.code === '22023' && pg.message === 'message not in conversation') {
      return { ok: false, refusal: 'message_not_in_conversation' };
    }
    return { ok: false, refusal: refusalOf(error) };
  }
};
