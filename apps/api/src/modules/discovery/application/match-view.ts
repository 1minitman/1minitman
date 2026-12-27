import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import {
  signedPhoto,
  type PhotoVariantUrls,
} from '../../member-profile/application/photo-variants';
import { distanceBand, parseDistanceBands } from '../domain/deck';
import {
  decodeMatchCursor,
  encodeMatchCursor,
  FRESH_PAGE_SIZE,
  INTRO_ENTITLEMENT,
  type MatchCursor,
} from '../domain/matches';
import { canOpenFullProfile } from '../domain/spec-profile';
import type { PresenceReader } from './deck-ports';
import type { UnreadBadge } from './likes';
import { BLACK_BADGE_UPSELL } from './reactions';
import {
  signCardPhoto,
  visibleSpecKeys,
  type CardPhotoSigner,
  type SpecConsent,
} from './shared-ports';

// `GET /v1/matches/{id}` (D5, MF1; MOD-07-API-06, P-0432; rule 21; TRX-246). MOD-07 owns the
// single-match read (ruling R1); MOD-08 extends it (MOD-08-API-02, P-0447, TRX-260;
// GAP-MOD07-16): the intro session's status and `decide_by`, and `GET /v1/matches`, the fresh
// matches (D8, ES3), built with the same card.

export interface MatchRow {
  id: string;
  kind: 'match' | 'maybe';
  status: string;
  introSessionId: string | null;
  introExpiresAt: string;
  createdAt: string;
  /** The intro session's status and choice deadline; null before a session exists. */
  introStatus: string | null;
  decideBy: string | null;
  other: {
    userId: string;
    nickname: string;
    age: number;
    isVerified: boolean;
    mainPhotoMediaId: string | null;
    distanceKm: number | null;
    sharedSpecs: string[];
    /** Invisible, or (P-1030) their `show_active_status` is off: never "active now". */
    invisible: boolean;
  };
}

export interface MatchReader {
  role(memberId: string): Promise<string | null>;
  /**
   * The match when it is `active`, the member is one of its two people and the other's profile is
   * readable (P-1030: any other status reads as an unknown id).
   */
  match(memberId: string, matchId: string): Promise<MatchRow | null>;
  /** Rule 21: `seen_by_a_at` or `seen_by_b_at`, whichever is the member's, the first time. */
  markSeen(memberId: string, matchId: string): Promise<void>;
  /** MOD-08-API-02: the member's fresh matches after `after`, newest first, at most `limit`. */
  fresh(memberId: string, after: MatchCursor | null, limit: number): Promise<MatchRow[]>;
  config(key: string): Promise<unknown>;
}

export interface MatchCard {
  user_id: string;
  nickname: string;
  age: number;
  is_verified: boolean;
  photo_url: string | null;
  /** P-1106: the main photo's media id and named sizes; null when `photo_url` is. */
  photo_media_id: string | null;
  photo_variants: PhotoVariantUrls | null;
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
  intro_status: string | null;
  decide_by: string | null;
  other: MatchCard;
}

export interface MatchPage {
  items: MatchView[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface MatchViews {
  view(memberId: string, matchId: string): Promise<MatchView>;
  /** `GET /v1/matches`: one page of fresh matches. */
  fresh(memberId: string, cursor?: string): Promise<MatchPage>;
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
  /** The shared resolver every entitlement gate reads (`intro.one_minute` for the list). */
  entitlements: EntitlementResolver;
  onBadgeError?: (error: unknown) => void;
}): MatchViews => {
  // P-1106: the main photo with its media id and named sizes, all null when unsignable.
  const cardPhoto = async (userId: string, mainPhotoMediaId: string | null) => {
    const photo = await signedPhoto(mainPhotoMediaId, (mediaId) =>
      signCardPhoto(deps.signer, userId, mediaId),
    );
    return {
      photo_url: photo.url,
      photo_media_id: photo.mediaId,
      photo_variants: photo.variants,
    };
  };
  const cardOf = async (
    memberId: string,
    other: MatchRow['other'],
    bands: number[],
    present: ReadonlySet<string>,
  ): Promise<MatchCard> => ({
    user_id: other.userId,
    nickname: other.nickname,
    age: other.age,
    is_verified: other.isVerified,
    ...(await cardPhoto(other.userId, other.mainPhotoMediaId)),
    distance_band: distanceBand(other.distanceKm, bands),
    shared_specs: await visibleSpecKeys(deps.consent, memberId, other.userId, other.sharedSpecs),
    active_now: !other.invisible && present.has(other.userId),
  });
  const viewOf = (row: MatchRow, card: MatchCard): MatchView => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    intro_session_id: row.introSessionId,
    intro_expires_at: row.introExpiresAt,
    created_at: row.createdAt,
    intro_status: row.introStatus,
    decide_by: row.decideBy,
    other: card,
  });
  return {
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
      const card = await cardOf(memberId, other, bands, present);
      await deps.reader.markSeen(memberId, matchId);
      try {
        await deps.badge.clear(memberId);
      } catch (error) {
        deps.onBadgeError?.(error);
      }
      return viewOf(row, card);
    },

    /**
     * The member's fresh matches (MOD-08 §4.1): 403 `entitlement` (`intro.one_minute`, upsell B0)
     * without the intro; a page of matches still waiting for their intro, newest first. Reading the
     * list marks nothing seen (rule 21 is the single read's).
     */
    async fresh(memberId, cursor) {
      const held: Readonly<Record<string, unknown>> =
        (await deps.entitlements.resolve(memberId))?.entitlements ?? {};
      if (held[INTRO_ENTITLEMENT] !== true) {
        throw new ProblemError('entitlement', {
          entitlement: INTRO_ENTITLEMENT,
          upsell: BLACK_BADGE_UPSELL,
        });
      }
      const after = cursor === undefined ? null : decodeMatchCursor(cursor);
      if (cursor !== undefined && !after) {
        throw new ProblemError('validation', {
          errors: [{ path: 'cursor', code: 'invalid_format', message: 'Unknown cursor' }],
        });
      }
      const rows = await deps.reader.fresh(memberId, after, FRESH_PAGE_SIZE + 1);
      const page = rows.slice(0, FRESH_PAGE_SIZE);
      const bands = parseDistanceBands(await deps.reader.config('discovery.distance_bands_km'));
      const present = await deps.presence.present(page.map((row) => row.other.userId));
      const items: MatchView[] = [];
      for (const row of page)
        items.push(viewOf(row, await cardOf(memberId, row.other, bands, present)));
      const last = page.at(-1);
      const more = rows.length > FRESH_PAGE_SIZE;
      return {
        items,
        next_cursor:
          more && last ? encodeMatchCursor({ createdAt: last.createdAt, id: last.id }) : null,
        has_more: more,
      };
    },
  };
};
