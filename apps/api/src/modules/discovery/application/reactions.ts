import {
  MATCH_CREATED_EVENT,
  MAYBE_CREATED_EVENT,
  type MatchCreatedData,
  type MaybeCreatedData,
} from '@1minitman/contracts';
import type { ReactionOutcome, ReactionRefusal, RecordReactionInput, Tx } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import { errorLabel, type Logger } from '../../../platform/logger';
import type { ReplayOn } from '../../verification';
import type { PendingActionCapture } from './pending-action-capture';
import type { PublishToUser, ReactionOutbox, ReactionStore } from './ports';
import { previousDay, type ServedSet } from './served-set';
import type { RestrictionCheck, RestrictionScope } from './shared-ports';
import {
  capPayload,
  type QuotaCache,
  type QuotaExhaustedDetails,
  type QuotaSnapshot,
  type SpecViewLedger,
  unverifiedRole,
} from './spec-quota';

// MOD-07-API-04 (P-0430, TRX-234): reactions, Undo and Rewind (MOD-07 plan §4.1; §4.2 events
// and outbox; §4.3 rules 1–9, 25–26).
//
// One member transaction per request: the served-card check, `record_reaction()` (the only
// writer, rule 1), and the N01–N03 outbox rows [TR §13.1]. A refused Like or Somewhat captures
// its pending action in the same transaction and commits it before the 403 (rule 3). The
// `match.created` / `maybe.created` events go to both members after the commit, never on a
// replay, and a failed publish never fails the request (the match is already stored; the app
// also reads it from the reaction answer and `GET /v1/matches/{id}`).
//
// MOD-07-API-03 (P-0429, TRX-237): the member's first reaction to a target in a local day spends a
// spec view (`spend_spec_view()`, row-locked) before `record_reaction()`, in a savepoint with it:
// at the cap the reaction is refused with `402 quota_exhausted` and nothing is written; a reaction
// `record_reaction()` refuses gives the view back with the savepoint. A replayed `client_id`
// never spends. Undo and Rewind never refund. The Redis fast path is updated after the commit.

/** The Black Badge upsell (1MM-STD-13 §5.1). */
export const BLACK_BADGE_UPSELL = 'B0';
/** The Gold plan upsell for Rewind (plan §4.1). */
export const GOLD_UPSELL = 'D15?plan=gold';

/**
 * GAP-MOD07-21 (coordinator, 12 Dec 2026): a member restricted from either scope cannot react
 * (AS1: no new conversations; excluded from discovery). Undo and Rewind make no new reaction.
 */
export const REACTION_RESTRICTION_SCOPES: readonly RestrictionScope[] = [
  'discovery',
  'new_conversations',
];

/** N01 (someone likes you) and N02 (one-sided Somewhat): batched, at most one an hour [§4.2]. */
export const hourBucket = (now: Date) => now.toISOString().slice(0, 13);
/** Dedupe keys; the outbox makes them unique per recipient (and channel). */
export const outboxKeys = {
  n01: (now: Date) => `n01:${hourBucket(now)}`,
  n02: (now: Date) => `n02:${hourBucket(now)}`,
  n03: (matchId: string) => `n03:${matchId}`,
};

/** The contract's `ReactionResult` (`POST /v1/reactions`, 200). */
export interface ReactionResult {
  reaction_id: string;
  replayed: boolean;
  match?: { id: string; kind: 'match' | 'maybe'; intro_session_id: string | null };
  undo_until?: string;
}

/** The contract's `ReactionUndone` (`/undo`, `/rewind`, 200). */
export interface ReactionUndone {
  reaction_id: string;
}

export interface ReactInput {
  targetId: string;
  kind: RecordReactionInput['kind'];
  /** The device outbox key (`client_id` on the wire, `reactions.client_reaction_id`). */
  clientReactionId: string;
  surface: NonNullable<RecordReactionInput['surface']>;
}

/** A match or maybe this reaction made (or upgraded), for the events. */
interface MadeMatch {
  matchId: string;
  kind: 'match' | 'maybe';
  introSessionId: string | null;
  window: { expiresAt: Date; hoursLeft: number };
}

/** The function's refusals, and the API's own: a restricted actor, an unavailable target. */
type Refusal = ReactionRefusal | 'restricted' | 'target_unavailable' | 'profile_paused';

type Applied =
  | { ok: true; outcome: ReactionOutcome; undoUntil: Date | null; made: MadeMatch | null }
  | { ok: false; refusal: Refusal };

/** `Applied`, with the quota's part: the day's count after a spend, or the cap refusal. */
type Counted =
  | (Extract<Applied, { ok: true }> & {
      spent: { localDay: string; snapshot: QuotaSnapshot } | null;
    })
  | Extract<Applied, { ok: false }>
  | { ok: false; refusal: 'quota_exhausted'; cap: QuotaExhaustedDetails };

/** Carries a refusal out of the spend savepoint, so the spend is rolled back with it. */
class RollBackSpend extends Error {
  constructor(readonly result: Extract<Counted, { ok: false }>) {
    super('spend rolled back');
  }
}

/** What a reaction at the cap does: a live one is refused; a replayed pending one is not. */
type AtCap = 'refuse' | 'record_unspent';

export interface ReactionsDeps {
  store: ReactionStore;
  servedSet: ServedSet;
  pendingCapture: PendingActionCapture;
  /** The restriction read, bound to the reaction's transaction. */
  restrictionCheckFor: (tx: Tx) => RestrictionCheck;
  outbox: ReactionOutbox;
  publish: PublishToUser;
  logger: Logger;
  /** MOD-07-API-03: `usage_counters` through `spend_spec_view()`. */
  specLedger: SpecViewLedger;
  /** MOD-07-API-03: the Redis fast path, updated after the commit (best effort). */
  quotaCache: QuotaCache;
  now?: () => Date;
}

export interface Reactions {
  /** `POST /v1/reactions`. Throws `ProblemError` for every refusal. */
  react(memberId: string, input: ReactInput): Promise<ReactionResult>;
  /** `POST /v1/reactions/undo`: a Pass inside its Undo window. */
  undo(memberId: string, targetId: string): Promise<ReactionUndone>;
  /** `POST /v1/reactions/rewind`: a Pass at any time, for `discovery.rewind` (Gold). */
  rewind(memberId: string, targetId: string): Promise<ReactionUndone>;
  /**
   * A stored pending Like or Somewhat, after approval (MOD-06 replay): the same path as a live
   * reaction without the served-card check (the card was served when the member was stopped).
   * `dropped` when it can no longer apply; throws on anything else, so it is retried.
   */
  replayPending(
    input: {
      memberId: string;
      kind: 'like' | 'somewhat';
      targetId: string;
      clientReactionId: string;
    },
    on?: ReplayOn,
  ): Promise<'done' | 'dropped'>;
}

export const createReactions = (deps: ReactionsDeps): Reactions => {
  const { store, outbox, logger } = deps;
  const clock = deps.now ?? (() => new Date());

  /** GAP-MOD07-21: a live restriction on any of the reaction scopes. */
  const restricted = async (tx: Tx, memberId: string) => {
    const check = deps.restrictionCheckFor(tx);
    for (const scope of REACTION_RESTRICTION_SCOPES) {
      if (await check.restrictedFrom(memberId, scope)) return true;
    }
    return false;
  };

  /** Rules 1–8 inside the caller's transaction: no served check, no pending capture. */
  const apply = async (tx: Tx, actorId: string, input: ReactInput, now: Date): Promise<Applied> => {
    const before =
      input.kind === 'pass' ? null : await store.lockPairMatch(tx, actorId, input.targetId);
    const result = await store.record(tx, { actorId, ...input });
    if (!result.ok) return result;
    const { outcome } = result;
    const undoUntil = input.kind === 'pass' ? await store.undoUntil(tx, outcome.reactionId) : null;
    if (outcome.replayed) return { ok: true, outcome, undoUntil, made: null };

    const made =
      outcome.matchId !== null &&
      outcome.matchKind !== null &&
      (before === null ||
        before.id !== outcome.matchId ||
        (before.kind === 'maybe' && outcome.matchKind === 'match'))
        ? {
            matchId: outcome.matchId,
            kind: outcome.matchKind,
            introSessionId: outcome.introSessionId,
            window: await store.introWindow(tx, outcome.matchId),
          }
        : null;

    // The outbox, in this transaction [TR §13.1]. A maybe has no template of its own (plan §3.1
    // lists N01–N03 only): its members get the `maybe.created` event. Each row carries the other
    // member as its actor, so a block between the two clears it (P-1033 (TRX-809)).
    if (made?.kind === 'match') {
      const pair = [
        { userId: actorId, otherId: input.targetId },
        { userId: input.targetId, otherId: actorId },
      ];
      for (const { userId, otherId } of pair) {
        await outbox.enqueue(tx, {
          templateCode: 'N03',
          recipient: { kind: 'member', userId },
          params: {
            name: await store.nickname(tx, otherId),
            hours: made.window.hoursLeft,
            match_id: made.matchId,
          },
          dedupeKey: outboxKeys.n03(made.matchId),
          actor: otherId,
        });
      }
    } else if (outcome.matchId === null && input.kind === 'like') {
      await outbox.enqueue(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId: input.targetId },
        dedupeKey: outboxKeys.n01(now),
        actor: actorId,
      });
    } else if (outcome.matchId === null && input.kind === 'somewhat') {
      await outbox.enqueue(tx, {
        templateCode: 'N02',
        recipient: { kind: 'member', userId: input.targetId },
        dedupeKey: outboxKeys.n02(now),
        actor: actorId,
      });
    }
    return { ok: true, outcome, undoUntil, made };
  };

  /**
   * `apply`, spending the day's spec view first when this is the actor's first reaction to the
   * target in `localDay` (null: a replay, which never spends). The spend and the reaction share a
   * savepoint, so a refusal of either leaves nothing behind.
   */
  const applyCounted = async (
    tx: Tx,
    actorId: string,
    input: ReactInput,
    now: Date,
    localDay: string | null,
    whenAtCap: AtCap,
  ): Promise<Counted> => {
    const unspent = async (on: Tx): Promise<Counted> => {
      const result = await apply(on, actorId, input, now);
      return result.ok ? { ...result, spent: null } : result;
    };
    if (localDay === null) return unspent(tx);
    if (await deps.specLedger.reactedOn(tx, actorId, input.targetId, localDay)) return unspent(tx);
    try {
      return await tx.transaction(async (savepoint): Promise<Counted> => {
        const spend = await deps.specLedger.spend(savepoint, actorId, localDay);
        if (!spend.allowed) {
          if (whenAtCap === 'record_unspent') return unspent(savepoint);
          const role = await deps.specLedger.role(savepoint, actorId);
          const exhausted = {
            ok: false,
            refusal: 'quota_exhausted',
            // `allowed` is false only under a cap.
            cap: capPayload({ role, used: spend.used, limit: spend.limit ?? spend.used }),
          } as const;
          // A Like or Somewhat without the Black Badge is refused for that first, so its pending
          // action is still stored (rule 3); whatever `record_reaction()` answers is rolled back.
          if (input.kind !== 'pass' && unverifiedRole(role)) {
            const result = await apply(savepoint, actorId, input, now);
            throw new RollBackSpend(result.ok ? exhausted : result);
          }
          throw new RollBackSpend(exhausted);
        }
        const result = await apply(savepoint, actorId, input, now);
        if (!result.ok) throw new RollBackSpend(result);
        return {
          ...result,
          spent: { localDay, snapshot: { used: spend.used, limit: spend.limit } },
        };
      });
    } catch (error) {
      if (error instanceof RollBackSpend) return error.result;
      throw error;
    }
  };

  /** After the commit: the fast path follows the authority; logged, never thrown. */
  const cacheSpend = async (memberId: string, applied: Counted) => {
    if (!applied.ok || !applied.spent) return;
    try {
      await deps.quotaCache.put(memberId, applied.spent.localDay, applied.spent.snapshot);
    } catch (error) {
      logger.warn('spec quota cache not updated', {
        error: errorLabel(error),
      });
    }
  };

  /** Both members, after the commit; logged, never thrown. */
  const announce = async (actorId: string, targetId: string, made: MadeMatch | null) => {
    if (!made) return;
    const data: MatchCreatedData | MaybeCreatedData = {
      match_id: made.matchId,
      kind: made.kind,
      intro_session_id: made.introSessionId,
      intro_expires_at: made.window.expiresAt.toISOString(),
    } as MatchCreatedData | MaybeCreatedData;
    const type = made.kind === 'match' ? MATCH_CREATED_EVENT : MAYBE_CREATED_EVENT;
    await Promise.all(
      [actorId, targetId].map(async (memberId) => {
        try {
          await deps.publish(memberId, { type, data });
        } catch (error) {
          logger.warn('match event publish failed', {
            event: type,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }),
    );
  };

  /**
   * The served-card rule (§4.3 rule 13; P-0430): today's set, or yesterday's across midnight.
   * Returns the member's local day.
   */
  const requireServed = async (
    tx: Tx,
    memberId: string,
    targetId: string,
    now: Date,
  ): Promise<string> => {
    const today = await store.localDay(tx, memberId, now);
    let served: boolean;
    try {
      served =
        (await deps.servedSet.has(memberId, targetId, today)) ||
        (await deps.servedSet.has(memberId, targetId, previousDay(today)));
    } catch (error) {
      logger.warn('served set unavailable, refusing the reaction', {
        error: errorLabel(error),
      });
      throw new ProblemError('dependency_unavailable');
    }
    // A card the member was never shown: answered as if the member did not exist.
    if (!served) throw new ProblemError('not_found');
    return today;
  };

  const refuse = (refused: Extract<Counted, { ok: false }>): never => {
    if (refused.refusal === 'quota_exhausted')
      throw new ProblemError('quota_exhausted', refused.cap);
    const { refusal } = refused;
    switch (refusal) {
      case 'restricted':
        throw new ProblemError('restricted');
      case 'profile_paused':
        // P-1441 (TRX-1216): resume to like or pass again.
        throw new ProblemError('profile_paused');
      case 'target_unavailable':
        // Suspended, banned, deleted, deletion pending, hidden: no state is revealed.
        throw new ProblemError('not_found');
      case 'verification_required':
        throw new ProblemError('entitlement', {
          entitlement: 'react.like_somewhat',
          upsell: BLACK_BADGE_UPSELL,
        });
      case 'blocked_pair':
        // P-1017 (MOD-09 rule 12): a blocked pair, either way, is answered as an unknown target.
        throw new ProblemError('not_found');
      case 'self_reaction':
        throw selfReaction();
      case 'unknown_target':
        throw new ProblemError('not_found');
      case 'unknown_actor':
        // The guard read the account a moment ago: an account gone mid-request is a fault.
        throw new Error('reaction by an unknown member');
    }
  };

  return {
    async react(memberId, input) {
      if (input.targetId === memberId) throw selfReaction();
      const now = clock();
      const applied = await store.inMemberTx(memberId, async (tx): Promise<Counted> => {
        // Rule 26: an outbox replay returns the first outcome, whatever changed since, and
        // spends nothing.
        let localDay: string | null = null;
        if (!(await store.isReplay(tx, memberId, input.clientReactionId))) {
          if (await restricted(tx, memberId)) return { ok: false, refusal: 'restricted' };
          if (await store.actorPaused(tx, memberId))
            return { ok: false, refusal: 'profile_paused' };
          localDay = await requireServed(tx, memberId, input.targetId, now);
          if (!(await store.targetAvailable(tx, memberId, input.targetId))) {
            return { ok: false, refusal: 'target_unavailable' };
          }
        }
        const result = await applyCounted(tx, memberId, input, now, localDay, 'refuse');
        if (!result.ok && result.refusal === 'verification_required' && input.kind !== 'pass') {
          // Rule 3: stored for replay after approval, committed with nothing else.
          await deps.pendingCapture.capture(tx, {
            memberId,
            kind: input.kind,
            targetId: input.targetId,
            surface: input.surface,
            clientReactionId: input.clientReactionId,
          });
        }
        return result;
      });
      if (!applied.ok) return refuse(applied);
      await cacheSpend(memberId, applied);
      await announce(memberId, input.targetId, applied.made);
      const { outcome, undoUntil } = applied;
      const match =
        applied.made ??
        (outcome.replayed && outcome.matchId && outcome.matchKind
          ? {
              matchId: outcome.matchId,
              kind: outcome.matchKind,
              introSessionId: outcome.introSessionId,
            }
          : null);
      return {
        reaction_id: outcome.reactionId,
        replayed: outcome.replayed,
        ...(match
          ? {
              match: {
                id: match.matchId,
                kind: match.kind,
                intro_session_id: match.introSessionId,
              },
            }
          : {}),
        ...(undoUntil ? { undo_until: undoUntil.toISOString() } : {}),
      };
    },

    undo: (memberId, targetId) =>
      store.inMemberTx(memberId, async (tx) => {
        const result = await store.undo(tx, { actorId: memberId, targetId, via: 'undo_toast' });
        if (!result.ok) throw new ProblemError('nothing_to_undo');
        return { reaction_id: result.reactionId };
      }),

    rewind: (memberId, targetId) =>
      store.inMemberTx(memberId, async (tx) => {
        if (!(await store.hasEntitlement(tx, memberId, 'discovery.rewind'))) {
          throw new ProblemError('entitlement', {
            entitlement: 'discovery.rewind',
            upsell: GOLD_UPSELL,
          });
        }
        const result = await store.undo(tx, { actorId: memberId, targetId, via: 'rewind' });
        if (!result.ok) throw new ProblemError('nothing_to_undo');
        return { reaction_id: result.reactionId };
      }),

    async replayPending({ memberId, kind, targetId, clientReactionId }, on) {
      const now = clock();
      // `pending_actions` keeps no surface; the function's default is used.
      const input: ReactInput = { targetId, kind, clientReactionId, surface: 'for_you' };
      const apply = async (tx: Tx): Promise<Counted> => {
        // A retry after a crash finds its own reaction and returns the first outcome.
        let localDay: string | null = null;
        if (!(await store.isReplay(tx, memberId, clientReactionId))) {
          if (await restricted(tx, memberId)) return { ok: false, refusal: 'restricted' };
          if (await store.actorPaused(tx, memberId))
            return { ok: false, refusal: 'profile_paused' };
          if (!(await store.targetAvailable(tx, memberId, targetId))) {
            return { ok: false, refusal: 'target_unavailable' };
          }
          localDay = await store.localDay(tx, memberId, now);
        }
        // P-0429: a first reaction of the day spends like a live one; at the cap it is still
        // recorded, unspent (the member's intent from before approval; GAP-MOD07-26).
        return applyCounted(tx, memberId, input, now, localDay, 'record_unspent');
      };
      // P-1411 (TRX-1186): on the replay's transaction when it gives one, never a second connection.
      const applied = on ? await apply(on.tx) : await store.inMemberTx(memberId, apply);
      // Restricted, blocked pair, target gone or unavailable, still not verified, self: it can
      // never apply.
      if (!applied.ok) return 'dropped';
      const effects = async () => {
        await cacheSpend(memberId, applied);
        await announce(memberId, targetId, applied.made);
      };
      if (on) on.afterCommit(effects);
      else await effects();
      return 'done';
    },
  };
};

const selfReaction = () =>
  new ProblemError('validation', {
    errors: [{ path: 'target_id', code: 'self', message: 'A member cannot react to themselves.' }],
  });
