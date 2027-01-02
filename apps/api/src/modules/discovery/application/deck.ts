import { ProblemError } from '../../../platform/errors';
import { signedPhoto } from '../../member-profile/application/photo-variants';
import {
  DECK_CACHE_SIZE,
  DEFAULT_SCARCITY_THRESHOLD,
  emptyReason,
  isStale,
  needsRefill,
  pageAllowance,
  parseDistanceSteps,
  positiveIntOr,
  servePage,
  showScarcity,
  SOURCED_DECK_TABS,
  suggestedDistance,
  type CachedDeck,
  type DeckCandidate,
} from '../domain/deck';
import type {
  CandidateSource,
  DeckCache,
  DeckReader,
  DeckTab,
  EntitlementCheck,
  PresenceReader,
  QuotaPort,
  RefillQueue,
} from './deck-ports';
import type { ServedSet } from './served-set';
import {
  visibleSpecKeys,
  signCardPhoto,
  type CardPhotoSigner,
  type RestrictionCheck,
  type SpecConsent,
} from './shared-ports';

// MOD-07-API-02 (P-0428, TRX-233): `GET /v1/discovery/deck` (MOD-07 plan §4.1, rules 12–17). The
// ranked candidate ids are cached per tab; each page serves up to 10 not served today and adds
// them to the served set. P-0622 (TRX-405): a low list is queued for `feed.refill` (the worker
// rebuilds it within a minute). P-1183 (TRX-957): queued when a page leaves fewer than three pages
// or the list is older than 15 minutes (stale-while-revalidate; lists are kept for the local day);
// the request rebuilds inline only when the list is missing, from another day, or empty.

export interface DeckDeps {
  candidates: CandidateSource;
  consent: SpecConsent;
  cache: DeckCache;
  served: ServedSet;
  reader: DeckReader;
  signer: CardPhotoSigner;
  presence: PresenceReader;
  restriction: RestrictionCheck;
  entitlements: EntitlementCheck;
  quota: QuotaPort;
  /** `feed.refill`'s queue (P-0622). Absent: a low list is rebuilt inline, as before. */
  refill?: RefillQueue;
  /** A queue failure never fails the deck (the list still serves; the next request asks again). */
  onRefillError?: (error: unknown) => void;
  /**
   * P-1150 (TRX-924): a served-set read that fails (a Redis timeout under load) never fails the
   * deck: the page is served without the day's de-dup (rule 13's "no repeat within a day" is an
   * ordering rule). A failed write is a 503 with Retry-After instead: the set is what lets the
   * member react to the cards (P-0430), so a page it does not record is never shown.
   */
  onServedSetError?: (error: unknown, step: 'read' | 'write') => void;
  /**
   * P-1293 (TRX-1067): the deck cache (a Redis timeout under load) never fails the deck either.
   * A failed read is no list (the deck is built, as for one that does not parse); a failed write,
   * after the served set has recorded the page, still serves the page (the next request builds or
   * reads the old list, and the served set de-dups either way).
   */
  onDeckCacheError?: (error: unknown, step: 'read' | 'write') => void;
  /** P-1183: the clock for a list's age (epoch ms) and a new list's stamp; tests fix them. */
  now?: () => number;
  stamp?: () => string;
}

/** P-1150: the Retry-After of the deck's 503 when the served set cannot record the page. */
export const DECK_SERVED_RETRY_AFTER_SECONDS = 2;

export const createDeck = (deps: DeckDeps) => {
  const now = deps.now ?? Date.now;
  const newStamp = deps.stamp ?? (() => crypto.randomUUID());
  return {
    async deck(memberId: string, tab: DeckTab) {
      // Nearby and New have no rule yet (GAP-MOD07-32, GAP-MOD07-33): 422 on the tab, the
      // contract unchanged (coordinator, 17 Dec 2026).
      if (!(SOURCED_DECK_TABS as readonly string[]).includes(tab)) {
        throw new ProblemError('validation', {
          errors: [{ path: 'tab', code: 'not_allowed', message: 'This tab is not available yet' }],
        });
      }
      if (await deps.restriction.restrictedFrom(memberId, 'discovery')) {
        throw new ProblemError('restricted');
      }
      // P-1441 (TRX-1216): a paused member browses no one until they resume, cached page or not.
      if (await deps.reader.paused(memberId)) throw new ProblemError('profile_paused');
      const localDay = await deps.reader.localDay(memberId);
      const counter = await deps.quota.remaining(memberId, localDay);
      // Rule 11: at the cap the deck answers 402 with the reaction route's upsell body.
      if (counter.remaining !== null && counter.limit !== null && counter.remaining <= 0) {
        throw new ProblemError(
          'quota_exhausted',
          await deps.quota.capProblem(memberId, counter.used, counter.limit),
        );
      }
      const quota = { used: counter.used, limit: counter.limit };
      if (tab === 'international') {
        if (!(await deps.entitlements.international(memberId))) {
          throw new ProblemError('entitlement', { entitlement: 'discovery.international' });
        }
        // Rule 17: never an empty list while no other market is open.
        if (!(await deps.reader.otherMarketOpen(memberId))) {
          return {
            tab,
            cards: [],
            quota,
            next_cursor: null,
            opening_soon: { waitlist_count: await deps.reader.waitlistCount(memberId) },
          };
        }
      }
      // P-1156: one read for the whole list (SMISMEMBER), not one per card. P-1150: a failed read
      // counts the list as unserved and stops the reads (a rebuild would wait out the timeout again).
      let readFailed = false;
      // P-1293 (TRX-1067): the cards served today and not reacted to come from the served set too
      // (SMEMBERS), so a failed read is P-1150's: none outstanding, the reads stopped, never a 500.
      // The page may then be a little long; the cap itself holds at the reaction (402, rule 11).
      const outstanding = async () => {
        try {
          return await deps.quota.outstanding(memberId, localDay);
        } catch (error) {
          readFailed = true;
          deps.onServedSetError?.(error, 'read');
          return 0;
        }
      };
      const allowance =
        counter.remaining === null
          ? pageAllowance(null, 0)
          : pageAllowance(counter.remaining, await outstanding());
      const servedOf = async (candidates: readonly DeckCandidate[]) => {
        if (readFailed || candidates.length === 0) return new Set<string>();
        try {
          return await deps.served.which(
            memberId,
            candidates.map((candidate) => candidate.userId),
            localDay,
          );
        } catch (error) {
          readFailed = true;
          deps.onServedSetError?.(error, 'read');
          return new Set<string>();
        }
      };

      // P-1183: a list built for another local day is that day's; today's first visit builds anew.
      // P-1293: a cache that cannot be read is no list: the deck is built.
      let stored: Awaited<ReturnType<DeckCache['get']>> = null;
      try {
        stored = await deps.cache.get(memberId, tab);
      } catch (error) {
        deps.onDeckCacheError?.(error, 'read');
      }
      const entry = stored && stored.day === localDay ? stored : null;
      let cached: readonly DeckCandidate[] | null = entry?.candidates ?? null;
      let seen = await servedOf(cached ?? []);
      const unserved = cached ? cached.length - seen.size : 0;
      // P-1183: with feed.refill a list that still holds anything serves it (a short page) while
      // the refill runs; only an empty one is rebuilt here. Without the queue, as before.
      const short = deps.refill
        ? unserved === 0 && allowance > 0
        : unserved < allowance || needsRefill(unserved);
      let built: CachedDeck | null = null;
      // P-1155: a list rebuilt in the last minute is not rebuilt again inline (the query cannot see
      // the served set, so it would return the same members); the page serves what is left.
      if (!cached || (short && !(await deps.cache.rebuiltRecently?.(memberId, tab)))) {
        // Ranked by the query itself (rule 13, on coarse facts only).
        cached = await deps.candidates.candidates(memberId, tab, DECK_CACHE_SIZE);
        seen = await servedOf(cached);
        built = { candidates: cached, stamp: newStamp(), day: localDay, builtAt: now() };
        await deps.cache.markRebuilt?.(memberId, tab);
      }
      const { page, rest } = servePage(cached, seen, allowance);
      // P-1183: queued when this page leaves fewer than three pages, or the list is past rule 13's
      // 15 minutes (stale-while-revalidate): the next list is built before it is needed.
      if (
        entry &&
        !built &&
        deps.refill &&
        (needsRefill(unserved - page.length) || isStale(entry.builtAt, now()))
      ) {
        try {
          await deps.refill.request(memberId, tab, localDay);
        } catch (error) {
          deps.onRefillError?.(error);
        }
      }
      // P-1150: recorded before the cache moves on, so a page the set refused stays in the list.
      if (page.length > 0) {
        try {
          await deps.served.add(
            memberId,
            page.map((candidate) => candidate.userId),
            localDay,
          );
        } catch (error) {
          deps.onServedSetError?.(error, 'write');
          throw new ProblemError('dependency_unavailable', {
            retry_after_seconds: DECK_SERVED_RETRY_AFTER_SECONDS,
          });
        }
      }
      // All served: the list is kept as it is, so the next page still says `seen_all_today`.
      // P-1293: the page is recorded by now; a cache that cannot be written does not refuse it.
      try {
        if (built) {
          await deps.cache.set(memberId, tab, {
            ...built,
            candidates: rest.length > 0 ? rest : cached,
          });
        } else if (entry && page.length > 0 && rest.length > 0) {
          // P-1183: only over the list this page was served from; a refill written meanwhile wins
          // (its served members are skipped by the day's served set).
          await deps.cache.keep(memberId, tab, { ...entry, candidates: rest });
        }
      } catch (error) {
        deps.onDeckCacheError?.(error, 'write');
      }

      const rows = new Map(
        (
          await deps.reader.cards(
            memberId,
            page.map((candidate) => candidate.userId),
            tab,
          )
        ).map((row) => [row.userId, row]),
      );
      const present = await deps.presence.present(page.map((candidate) => candidate.userId));
      const cards = [];
      for (const candidate of page) {
        const row = rows.get(candidate.userId);
        // A member who left the pool since the cache was built is skipped, never shown.
        if (!row) continue;
        // P-1106: the media id and named sizes beside the main photo, all null when unsignable.
        const photo = await signedPhoto(row.mainPhotoMediaId, (mediaId) =>
          signCardPhoto(deps.signer, candidate.userId, mediaId),
        );
        cards.push({
          user_id: candidate.userId,
          nickname: row.nickname,
          age: row.age,
          is_verified: row.isVerified,
          photo_url: photo.url,
          photo_media_id: photo.mediaId,
          photo_variants: photo.variants,
          distance_band: candidate.distanceBand,
          shared_specs: await visibleSpecKeys(
            deps.consent,
            memberId,
            candidate.userId,
            candidate.sharedSpecs,
          ),
          active_now: !row.invisible && present.has(candidate.userId),
        });
      }

      const result: Record<string, unknown> = { tab, cards, quota, next_cursor: null };
      // A page held back by the quota (cards still waiting for a reaction) is not an empty deck.
      if (cards.length === 0 && allowance > 0) {
        result.empty = {
          reason: emptyReason(cached.length),
          filters: await deps.reader.filters(memberId),
        };
      }
      const city = await deps.reader.cityOf(memberId);
      if (city !== null) {
        const joined = await deps.reader.joinedThisWeek(memberId, city.id);
        const threshold = positiveIntOr(
          await deps.reader.config('discovery.scarcity_threshold'),
          DEFAULT_SCARCITY_THRESHOLD,
        );
        if (showScarcity(joined, threshold)) {
          result.scarcity = {
            specs_left: rest.length,
            joined_this_week: joined,
            city_id: city.id,
            city_name: city.name,
            // GAP-MOD07-06 (P-0777): the next radius worth widening to. Distance does not apply to
            // the international tab (Gold's chosen countries).
            suggested_distance_km:
              tab === 'international'
                ? null
                : suggestedDistance(
                    (await deps.reader.filters(memberId)).max_distance_km,
                    parseDistanceSteps(await deps.reader.config('discovery.distance_steps_km')),
                  ),
          };
        }
      }
      return result;
    },
  };
};

export type Deck = ReturnType<typeof createDeck>;
