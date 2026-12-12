import { sql } from 'drizzle-orm';
import type { FeedSurface, MatchKind, ReactionKind, UndoVia } from './schema/discovery';
import type { MemberRole } from './schema/identity';
import type { Tx } from './transactions';

// MOD-07-DB-01: typed wrappers of the discovery and matching functions of migrations 0001 and 0007
// (MOD-07 plan §3.1, §4.3 rules 1–11). Reactions are written only through `record_reaction()`
// (rule 1); a spec view is spent only through `spend_spec_view()` (rule 10). Each wrapper runs in
// the caller's transaction, inside a savepoint, so a refusal comes back as a typed result and the
// caller's transaction stays usable (rule 3 stores a pending action after a refused Like). Errors
// that are programming faults (a call as another member, or with no member context) are thrown as
// `DiscoveryGuardError`; anything unexpected is thrown as it came.

/** The SQLSTATE of a PostgreSQL error, through Drizzle's wrapper (`cause`). */
const pgError = (
  error: unknown,
): { code: string; message: string; hint?: string; constraint?: string } | null => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, message, hint, constraint_name } = e as {
      code?: unknown;
      message?: unknown;
      hint?: unknown;
      constraint_name?: unknown;
    };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return {
        code,
        message: typeof message === 'string' ? message : '',
        ...(typeof hint === 'string' ? { hint } : {}),
        ...(typeof constraint_name === 'string' ? { constraint: constraint_name } : {}),
      };
    }
  }
  return null;
};

/**
 * The 0007 actor guard of `record_reaction()` and `undo_reaction()` refused the call (42501):
 * `actor_mismatch` (the actor is not `app.user_id`) or `member_context_required` (the member API
 * login with no `app.user_id`). Never a member's input: the actor comes from the access token.
 */
export class DiscoveryGuardError extends Error {
  override readonly name = 'DiscoveryGuardError';
  constructor(
    readonly reason: 'actor_mismatch' | 'member_context_required',
    options?: { cause?: unknown },
  ) {
    super(`discovery call refused: ${reason}`, options);
  }
}

/** Throws the guard error for the 0007 guard's two messages; returns otherwise. */
const throwIfGuard = (error: unknown, pg: ReturnType<typeof pgError>) => {
  if (pg?.code !== '42501') return;
  if (pg.message === 'actor mismatch')
    throw new DiscoveryGuardError('actor_mismatch', { cause: error });
  if (pg.message === 'member context required')
    throw new DiscoveryGuardError('member_context_required', { cause: error });
};

/** The foreign key named by a 23503 on `reactions`, as the member it points at. */
const unknownMember = (pg: ReturnType<typeof pgError>): 'actor' | 'target' | null => {
  if (pg?.code !== '23503') return null;
  if (pg.constraint === 'reactions_actor_id_fkey') return 'actor';
  if (pg.constraint === 'reactions_target_id_fkey') return 'target';
  return null;
};

export interface RecordReactionInput {
  /** The member reacting: the access token's subject, never a request value. */
  actorId: string;
  targetId: string;
  kind: ReactionKind;
  /** The device outbox's idempotency key (`reactions.client_reaction_id`). */
  clientReactionId: string;
  /** Defaults to `for_you`, as the function does. */
  surface?: FeedSurface;
}

export interface ReactionOutcome {
  reactionId: string;
  /** True for an outbox replay of a known `clientReactionId`: nothing was written. */
  replayed: boolean;
  /** The pair's active match when this reaction completed it (or, on a replay, the pair has one). */
  matchId: string | null;
  matchKind: MatchKind | null;
  introSessionId: string | null;
}

/**
 * Why `record_reaction()` refused; nothing was written.
 * - `self_reaction`: actor and target are the same member (22023).
 * - `verification_required`: a Like or Somewhat by a member below `ACTIVE` (42501, hint
 *   `black_badge`): the caller stores the pending action (rule 3).
 * - `blocked_pair`: either member has blocked the other (42501, rule 4).
 * - `unknown_actor` / `unknown_target`: no such user (23503 on `reactions_actor_id_fkey` /
 *   `reactions_target_id_fkey`).
 */
export type ReactionRefusal =
  'self_reaction' | 'verification_required' | 'blocked_pair' | 'unknown_actor' | 'unknown_target';

export type RecordReactionResult =
  { ok: true; outcome: ReactionOutcome } | { ok: false; refusal: ReactionRefusal };

/**
 * `record_reaction(p_actor, p_target, p_kind, p_client_id, p_surface)` [TR §8.4]: replay check,
 * role check, block check, pair lock, upsert, `reaction_history` row; a Pass sets the undo window
 * and the pass cooldown; a Like or Somewhat answering a live Like or Somewhat makes (or upgrades)
 * the pair's match and its intro session.
 */
export const recordReaction = async (
  tx: Tx,
  input: RecordReactionInput,
): Promise<RecordReactionResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_reaction_id: string;
        o_replayed: boolean;
        o_match_id: string | null;
        o_match_kind: MatchKind | null;
        o_intro_session_id: string | null;
      }>(sql`
        SELECT o_reaction_id::text AS o_reaction_id, o_replayed, o_match_id::text AS o_match_id,
               o_match_kind::text AS o_match_kind, o_intro_session_id::text AS o_intro_session_id
          FROM record_reaction(${input.actorId}::uuid, ${input.targetId}::uuid,
                               ${input.kind}::reaction_t, ${input.clientReactionId}::uuid,
                               ${input.surface ?? 'for_you'}::feed_surface_t)`),
    );
    const row = rows[0]!;
    return {
      ok: true,
      outcome: {
        reactionId: row.o_reaction_id,
        replayed: row.o_replayed,
        matchId: row.o_match_id,
        matchKind: row.o_match_kind,
        introSessionId: row.o_intro_session_id,
      },
    };
  } catch (error) {
    const pg = pgError(error);
    throwIfGuard(error, pg);
    if (pg?.code === '22023' && pg.message === 'cannot react to yourself')
      return { ok: false, refusal: 'self_reaction' };
    if (pg?.code === '42501' && pg.hint === 'black_badge')
      return { ok: false, refusal: 'verification_required' };
    if (pg?.code === '42501' && pg.message === 'pair is blocked')
      return { ok: false, refusal: 'blocked_pair' };
    const unknown = unknownMember(pg);
    if (unknown)
      return { ok: false, refusal: unknown === 'actor' ? 'unknown_actor' : 'unknown_target' };
    throw error;
  }
};

export interface UndoReactionInput {
  actorId: string;
  targetId: string;
  /** `undo_toast` (inside `undo_until`, the default) or `rewind` (Gold, any time; the caller checks the entitlement). */
  via?: UndoVia;
}

export type UndoReactionResult =
  | { ok: true; reactionId: string }
  /** No live Pass on the target, or the undo window has passed (22023). Nothing was written. */
  | { ok: false; refusal: 'nothing_to_undo' };

/**
 * `undo_reaction(p_actor, p_target, p_via)`: undoes the actor's live Pass (inside `undo_until`
 * for `undo_toast`, any time for `rewind`), lowers `pass_count`, removes the pass cooldown and
 * writes an `undo` or `rewind` history row (rule 9).
 */
export const undoReaction = async (
  tx: Tx,
  input: UndoReactionInput,
): Promise<UndoReactionResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ id: string }>(sql`
        SELECT undo_reaction(${input.actorId}::uuid, ${input.targetId}::uuid,
                             ${input.via ?? 'undo_toast'})::text AS id`),
    );
    return { ok: true, reactionId: rows[0]!.id };
  } catch (error) {
    const pg = pgError(error);
    throwIfGuard(error, pg);
    if (pg?.code === '22023' && pg.message === 'nothing to undo or undo window passed')
      return { ok: false, refusal: 'nothing_to_undo' };
    throw error;
  }
};

export interface SpendSpecViewInput {
  memberId: string;
  /** The member's local date (`profiles.timezone`), `YYYY-MM-DD`: the quota resets at local midnight. */
  localDay: string;
}

export type SpendSpecViewResult =
  | {
      ok: true;
      /** False at the cap: nothing was spent (AS6, `402 quota_exhausted`, rule 11). */
      allowed: boolean;
      /** Views spent that day, this one included when allowed. */
      used: number;
      /** The day's cap; null means no daily limit (Premium, Gold). */
      limit: number | null;
    }
  /** No such member (22023). */
  | { ok: false; refusal: 'unknown_member' };

/**
 * `spend_spec_view(p_user, p_local_day)` [TR §8.5], [OD-03]: spends one spec view of the member's
 * local day on `usage_counters` (`specs_viewed`, row-locked) unless the day's cap is reached.
 */
export const spendSpecView = async (
  tx: Tx,
  input: SpendSpecViewInput,
): Promise<SpendSpecViewResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ o_allowed: boolean; o_used: number; o_limit: number | null }>(sql`
        SELECT o_allowed, o_used, o_limit
          FROM spend_spec_view(${input.memberId}::uuid, ${input.localDay}::date)`),
    );
    const row = rows[0]!;
    return { ok: true, allowed: row.o_allowed, used: row.o_used, limit: row.o_limit };
  } catch (error) {
    const pg = pgError(error);
    if (pg?.code === '22023' && pg.message.startsWith('unknown member'))
      return { ok: false, refusal: 'unknown_member' };
    throw error;
  }
};

/**
 * `daily_spec_cap(p_role)` [OD-03]: the specs a role may view per local day, from
 * `discovery.daily_cap.basic` (BASIC, PENDING_REVIEW; 25 when unset) and
 * `discovery.daily_cap.verified_free` (ACTIVE; 50 when unset); null (no limit) for CLASSIC and SUPER.
 */
export const dailySpecCap = async (tx: Tx, role: MemberRole): Promise<number | null> => {
  const rows = await tx.execute<{ cap: number | null }>(
    sql`SELECT daily_spec_cap(${role}::member_role_t) AS cap`,
  );
  return rows[0]!.cap;
};
