import type { ProblemDetails } from '../../../platform/errors';
import type { DeckCandidate } from '../domain/deck';

export type { ServedSet } from './served-set';
export type { CardPhotoSigner, RestrictionCheck, SpecConsent } from './shared-ports';

// Ports of the deck (MOD-07-API-02, P-0428). The ones marked "follow-up" get their adapters when
// the MOD-04 and MOD-05 stacks merge (coordinator, 12 Dec 2026): until then the deck is not
// mounted and `/v1/discovery/deck` stays docs-only.

export type DeckTab = 'for_you' | 'nearby' | 'new' | 'international';

/**
 * Follow-up (MOD-04-API-02's filter rules): the discovery query (rule 12) for the viewer and tab,
 * up to `limit` candidates. `sharedSpecs` are `<set_key>:<option_key>` keys.
 */
export interface CandidateSource {
  candidates(viewerId: string, tab: DeckTab, limit: number): Promise<DeckCandidate[]>;
}

/** The cached ranked candidates of a member's tab (`feed:{user_id}:{tab}`), with their facts. */
export interface DeckCache {
  get(memberId: string, tab: DeckTab): Promise<DeckCandidate[] | null>;
  set(memberId: string, tab: DeckTab, candidates: readonly DeckCandidate[]): Promise<void>;
  /**
   * P-1155: the tab's list was rebuilt in the last minute, by `feed.refill` or by the deck
   * (`feed:refilled:{user_id}:{tab}`). Absent, or unreadable: false.
   */
  rebuiltRecently?(memberId: string, tab: DeckTab): Promise<boolean>;
  /** P-1155: records an inline rebuild of the tab's list for the minute. Never throws. */
  markRebuilt?(memberId: string, tab: DeckTab): Promise<void>;
}

export interface CardRow {
  userId: string;
  nickname: string;
  age: number;
  isVerified: boolean;
  /** The main photo's asset when it is approved and active; null otherwise. */
  mainPhotoMediaId: string | null;
  /** `profiles.presence_pref = 'invisible'`: never published as present (rule 14). */
  invisible: boolean;
}

/** Presence (`presence:{user_id}`, MOD-00's transport): who is connected now. */
export interface PresenceReader {
  present(ids: readonly string[]): Promise<ReadonlySet<string>>;
}

/** The viewer's own facts the deck needs, and the cards' rows. */
export interface DeckReader {
  /** The member's local day (MOD-07-API-04's `memberLocalDay`). */
  localDay(memberId: string): Promise<string>;
  /** The member's city and its name (one read, GAP-MOD07-43); null without a city. */
  cityOf(memberId: string): Promise<{ id: number; name: string } | null>;
  /** The filters ES1's copy names: the viewer's distance and ages (`partner_preferences`). */
  filters(memberId: string): Promise<{ max_distance_km: number; age_min: number; age_max: number }>;
  /** The cards of a cached page, rechecked live against the tab's exclusion rules (P-1155). */
  cards(viewerId: string, ids: readonly string[], tab: DeckTab): Promise<CardRow[]>;
  /** New verified members who joined the city this week (rule 16, real counts). */
  joinedThisWeek(memberId: string, cityId: number): Promise<number>;
  /** Rule 17: a market other than the member's is open for the international tab. */
  otherMarketOpen(memberId: string): Promise<boolean>;
  waitlistCount(memberId: string): Promise<number>;
  config(key: string): Promise<unknown>;
}

/** The viewer's entitlements: `discovery.international` (Gold) for the international tab. */
export interface EntitlementCheck {
  international(memberId: string): Promise<boolean>;
}

/**
 * The daily spec quota (MOD-07-API-03, P-0429; its adapter is the follow-up's, over
 * `specQuota`). Only a reaction spends (TRX-237); a served card does not. `remaining` is null with
 * no cap. `outstanding` counts today's served cards the member has not reacted to yet.
 * `capProblem` is the 402 body, the reaction route's own (`specQuota.capPayload`).
 */
export interface QuotaPort {
  remaining(
    memberId: string,
    localDay: string,
  ): Promise<{ used: number; limit: number | null; remaining: number | null }>;
  outstanding(memberId: string, localDay: string): Promise<number>;
  capProblem(memberId: string, used: number, limit: number): Promise<ProblemDetails>;
}

/**
 * `feed.refill`'s queue (MOD-07 plan §4.2; P-0622, TRX-405): asks the worker to rebuild the member's
 * cached list for the tab. Idempotent: a member's tab is queued once however often it is asked.
 */
export interface RefillQueue {
  request(memberId: string, tab: DeckTab): Promise<void>;
}
