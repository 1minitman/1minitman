import {
  MATCH_CREATED_EVENT,
  MAYBE_CREATED_EVENT,
  type MatchCreatedData,
  type MaybeCreatedData,
} from '@1minitman/contracts';
import type { ReactionOutcome, ReactionRefusal, RecordReactionInput, Tx } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { PendingActionCapture } from './pending-action-capture';
import type { PublishToUser, ReactionOutbox, ReactionStore } from './ports';
import { previousDay, type ServedSet } from './served-set';
import type { RestrictionCheck, RestrictionScope } from './shared-ports';

// MOD-07-API-04 (P-0430, TRX-234): reactions, Undo and Rewind (MOD-07 plan §4.1; §4.2 events
// and outbox; §4.3 rules 1–9, 25–26).
//
// One member transaction per request: the served-card check, `record_reaction()` (the only
// writer, rule 1), and the N01–N03 outbox rows [TR §13.1]. A refused Like or Somewhat captures
// its pending action in the same transaction and commits it before the 403 (rule 3). The
// `match.created` / `maybe.created` events go to both members after the commit, never on a
// replay, and a failed publish never fails the request (the match is already stored; the app
// also reads it from the reaction answer and `GET /v1/matches/{id}`).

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
type Refusal = ReactionRefusal | 'restricted' | 'target_unavailable';

type Applied =
  | { ok: true; outcome: ReactionOutcome; undoUntil: Date | null; made: MadeMatch | null }
  | { ok: false; refusal: Refusal };

export interface ReactionsDeps {
  store: ReactionStore;
  servedSet: ServedSet;
  pendingCapture: PendingActionCapture;
  /** The restriction read, bound to the reaction's transaction. */
  restrictionCheckFor: (tx: Tx) => RestrictionCheck;
  outbox: ReactionOutbox;
  publish: PublishToUser;
  logger: Logger;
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
  replayPending(input: {
    memberId: string;
    kind: 'like' | 'somewhat';
    targetId: string;
    clientReactionId: string;
  }): Promise<'done' | 'dropped'>;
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
    // lists N01–N03 only): its members get the `maybe.created` event.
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
            name: await store.firstName(tx, otherId),
            hours: made.window.hoursLeft,
            match_id: made.matchId,
          },
          dedupeKey: outboxKeys.n03(made.matchId),
        });
      }
    } else if (outcome.matchId === null && input.kind === 'like') {
      await outbox.enqueue(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId: input.targetId },
        dedupeKey: outboxKeys.n01(now),
      });
    } else if (outcome.matchId === null && input.kind === 'somewhat') {
      await outbox.enqueue(tx, {
        templateCode: 'N02',
        recipient: { kind: 'member', userId: input.targetId },
        dedupeKey: outboxKeys.n02(now),
      });
    }
    return { ok: true, outcome, undoUntil, made };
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

  /** The served-card rule (§4.3 rule 13; P-0430): today's set, or yesterday's across midnight. */
  const requireServed = async (tx: Tx, memberId: string, targetId: string, now: Date) => {
    const today = await store.localDay(tx, memberId, now);
    let served: boolean;
    try {
      served =
        (await deps.servedSet.has(memberId, targetId, today)) ||
        (await deps.servedSet.has(memberId, targetId, previousDay(today)));
    } catch (error) {
      logger.warn('served set unavailable, refusing the reaction', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw new ProblemError('dependency_unavailable');
    }
    // A card the member was never shown: answered as if the member did not exist.
    if (!served) throw new ProblemError('not_found');
  };

  const refuse = (refusal: Refusal): never => {
    switch (refusal) {
      case 'restricted':
        throw new ProblemError('restricted');
      case 'target_unavailable':
        // Suspended, banned, deleted, deletion pending, hidden: no state is revealed.
        throw new ProblemError('not_found');
      case 'verification_required':
        throw new ProblemError('entitlement', {
          entitlement: 'react.like_somewhat',
          upsell: BLACK_BADGE_UPSELL,
        });
      case 'blocked_pair':
        throw new ProblemError('blocked');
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
      const applied = await store.inMemberTx(memberId, async (tx) => {
        // Rule 26: an outbox replay returns the first outcome, whatever changed since.
        if (!(await store.isReplay(tx, memberId, input.clientReactionId))) {
          if (await restricted(tx, memberId)) return { ok: false, refusal: 'restricted' } as const;
          await requireServed(tx, memberId, input.targetId, now);
          if (!(await store.targetAvailable(tx, memberId, input.targetId))) {
            return { ok: false, refusal: 'target_unavailable' } as const;
          }
        }
        const result = await apply(tx, memberId, input, now);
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
      if (!applied.ok) return refuse(applied.refusal);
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

    async replayPending({ memberId, kind, targetId, clientReactionId }) {
      const now = clock();
      // `pending_actions` keeps no surface; the function's default is used.
      const input: ReactInput = { targetId, kind, clientReactionId, surface: 'for_you' };
      const applied = await store.inMemberTx(memberId, async (tx): Promise<Applied> => {
        // A retry after a crash finds its own reaction and returns the first outcome.
        if (!(await store.isReplay(tx, memberId, clientReactionId))) {
          if (await restricted(tx, memberId)) return { ok: false, refusal: 'restricted' };
          if (!(await store.targetAvailable(tx, memberId, targetId))) {
            return { ok: false, refusal: 'target_unavailable' };
          }
        }
        return apply(tx, memberId, input, now);
      });
      // Restricted, blocked pair, target gone or unavailable, still not verified, self: it can
      // never apply.
      if (!applied.ok) return 'dropped';
      await announce(memberId, targetId, applied.made);
      return 'done';
    },
  };
};

const selfReaction = () =>
  new ProblemError('validation', {
    errors: [{ path: 'target_id', code: 'self', message: 'A member cannot react to themselves.' }],
  });
