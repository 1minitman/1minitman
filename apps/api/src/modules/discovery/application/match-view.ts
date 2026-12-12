import { ProblemError } from '../../../platform/errors';
import { distanceBand, parseDistanceBands } from '../domain/deck';
import { canOpenFullProfile } from '../domain/spec-profile';
import type { PresenceReader } from './deck-ports';
import type { UnreadBadge } from './likes';
import { BLACK_BADGE_UPSELL } from './reactions';
import { visibleSpecKeys, type CardPhotoSigner, type SpecConsent } from './shared-ports';

// `GET /v1/matches/{id}` (D5, MF1; MOD-07-API-06, P-0432; rule 21; TRX-246). MOD-07 owns the
// single-match read (ruling R1); MOD-08 extends it.

export interface MatchRow {
  id: string;
  kind: 'match' | 'maybe';
  status: string;
  introSessionId: string | null;
  introExpiresAt: string;
  createdAt: string;
  other: {
    userId: string;
    nickname: string;
    age: number;
    isVerified: boolean;
    mainPhotoMediaId: string | null;
    distanceKm: number | null;
    sharedSpecs: string[];
    invisible: boolean;
  };
}

export interface MatchReader {
  role(memberId: string): Promise<string | null>;
  /** The match when the member is one of its two people and the other's profile is readable. */
  match(memberId: string, matchId: string): Promise<MatchRow | null>;
  /** Rule 21: `seen_by_a_at` or `seen_by_b_at`, whichever is the member's, the first time. */
  markSeen(memberId: string, matchId: string): Promise<void>;
  config(key: string): Promise<unknown>;
}

export interface MatchCard {
  user_id: string;
  nickname: string;
  age: number;
  is_verified: boolean;
  photo_url: string | null;
  distance_band: string | null;
  shared_specs: string[];
  active_now: boolean;
}

export interface MatchView {
  id: string;
  kind: 'match' | 'maybe';
  status: string;
  intro_session_id: string | null;
  intro_expires_at: string;
  created_at: string;
  other: MatchCard;
}

export interface MatchViews {
  view(memberId: string, matchId: string): Promise<MatchView>;
}

/**
 * The Black Badge (403 `entitlement`, upsell B0), then 404 unless the member is one of the two.
 * The other member's card is built as the deck builds one: a signed main photo, a band from coarse
 * points, shared specs with sensitive answers only while both consent now, "active now" from live
 * presence and never for an invisible member. The read marks the match seen and clears the badge.
 */
export const createMatchViews = (deps: {
  reader: MatchReader;
  signer: CardPhotoSigner;
  consent: SpecConsent;
  presence: PresenceReader;
  badge: UnreadBadge;
  onBadgeError?: (error: unknown) => void;
}): MatchViews => ({
  async view(memberId, matchId) {
    const role = await deps.reader.role(memberId);
    if (!role || !canOpenFullProfile(role)) {
      throw new ProblemError('entitlement', { upsell: BLACK_BADGE_UPSELL });
    }
    const row = await deps.reader.match(memberId, matchId);
    if (!row) throw new ProblemError('not_found');
    const { other } = row;
    const bands = parseDistanceBands(await deps.reader.config('discovery.distance_bands_km'));
    const present = await deps.presence.present([other.userId]);
    const card: MatchCard = {
      user_id: other.userId,
      nickname: other.nickname,
      age: other.age,
      is_verified: other.isVerified,
      photo_url: other.mainPhotoMediaId
        ? ((await deps.signer.sign({ userId: other.userId, mediaId: other.mainPhotoMediaId }))
            ?.url ?? null)
        : null,
      distance_band: distanceBand(other.distanceKm, bands),
      shared_specs: await visibleSpecKeys(deps.consent, memberId, other.userId, other.sharedSpecs),
      active_now: !other.invisible && present.has(other.userId),
    };
    await deps.reader.markSeen(memberId, matchId);
    try {
      await deps.badge.clear(memberId);
    } catch (error) {
      deps.onBadgeError?.(error);
    }
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      intro_session_id: row.introSessionId,
      intro_expires_at: row.introExpiresAt,
      created_at: row.createdAt,
      other: card,
    };
  },
});
