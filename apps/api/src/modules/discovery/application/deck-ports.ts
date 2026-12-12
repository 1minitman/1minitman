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
  cityOf(memberId: string): Promise<number | null>;
  /** The filters ES1's copy names: the viewer's distance and ages (`partner_preferences`). */
  filters(memberId: string): Promise<{ max_distance_km: number; age_min: number; age_max: number }>;
  cards(viewerId: string, ids: readonly string[]): Promise<CardRow[]>;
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

/** Follow-up (MOD-07-API-03, P-0429): the daily counter, read only. */
export interface QuotaPort {
  peek(memberId: string): Promise<{ used: number; limit: number | null }>;
}
