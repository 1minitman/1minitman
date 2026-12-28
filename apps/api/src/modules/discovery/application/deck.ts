import { ProblemError } from '../../../platform/errors';
import { signedPhoto } from '../../member-profile/application/photo-variants';
import {
  DECK_CACHE_SIZE,
  DEFAULT_SCARCITY_THRESHOLD,
  emptyReason,
  needsRefill,
  pageAllowance,
  parseDistanceSteps,
  positiveIntOr,
  servePage,
  showScarcity,
  SOURCED_DECK_TABS,
  suggestedDistance,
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
// them to the served set. P-0622 (TRX-405): under 15 unserved the tab is queued for `feed.refill`
// (the worker rebuilds the list within a minute); the request rebuilds it inline only when the
// cache is missing or cannot fill this page.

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
}

/** P-1150: the Retry-After of the deck's 503 when the served set cannot record the page. */
export const DECK_SERVED_RETRY_AFTER_SECONDS = 2;

export const createDeck = (deps: DeckDeps) => {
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
      const allowance =
        counter.remaining === null
          ? pageAllowance(null, 0)
          : pageAllowance(counter.remaining, await deps.quota.outstanding(memberId, localDay));
      // P-1156: one read for the whole list (SMISMEMBER), not one per card. P-1150: a failed read
      // counts the list as unserved and stops the reads (a rebuild would wait out the timeout again).
      let readFailed = false;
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

      let cached = await deps.cache.get(memberId, tab);
      let seen = await servedOf(cached ?? []);
      const unserved = cached ? cached.length - seen.size : 0;
      const short = unserved < allowance || (!deps.refill && needsRefill(unserved));
      // P-1155: a list rebuilt in the last minute is not rebuilt again inline (the query cannot see
      // the served set, so it would return the same members); the page serves what is left.
      if (!cached || (short && !(await deps.cache.rebuiltRecently?.(memberId, tab)))) {
        // Ranked by the query itself (rule 13, on coarse facts only).
        cached = await deps.candidates.candidates(memberId, tab, DECK_CACHE_SIZE);
        seen = await servedOf(cached);
        await deps.cache.markRebuilt?.(memberId, tab);
      } else if (deps.refill && needsRefill(unserved)) {
        try {
          await deps.refill.request(memberId, tab);
        } catch (error) {
          deps.onRefillError?.(error);
        }
      }
      const { page, rest } = servePage(cached, seen, allowance);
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
      await deps.cache.set(memberId, tab, rest.length > 0 ? rest : cached);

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
