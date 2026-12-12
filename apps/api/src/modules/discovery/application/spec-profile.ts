import { ProblemError } from '../../../platform/errors';
import { distanceBand, parseDistanceBands } from '../domain/deck';
import { canOpenFullProfile, incognitoAllows } from '../domain/spec-profile';
import { BLACK_BADGE_UPSELL } from './reactions';
import {
  visibleSpecKeys,
  type CardPhotoSigner,
  type RestrictionCheck,
  type SpecConsent,
} from './shared-ports';

// `GET /v1/specs/{userId}`, `POST /v1/specs/{userId}/hide`, `DELETE /v1/me/hidden/{userId}`
// (MOD-07-API-05, P-0431; rules 18 and 22; TRX-235).

/** The target as the viewer may see them (`visibleToViewer` already applied), or null. */
export interface SpecProfileRow {
  userId: string;
  nickname: string;
  age: number;
  isVerified: boolean;
  intention: string | null;
  bio: string | null;
  incognito: boolean;
  /** The target liked or somewhat-ed the viewer (live), or the two have an active match. */
  likedViewerOrMatched: boolean;
  /** From coarse points only (rule 15); null when either point is missing or distance is hidden. */
  distanceKm: number | null;
}

export interface SpecProfileReader {
  /** The viewer's role (`users.role`), or null for an unknown member. */
  role(viewerId: string): Promise<string | null>;
  profile(viewerId: string, targetId: string): Promise<SpecProfileRow | null>;
  /** Approved, active photos in profile order, the main photo first. */
  photoIds(viewerId: string, targetId: string): Promise<string[]>;
  /** The target's vibe tags (B7), as slugs in their order. */
  interests(viewerId: string, targetId: string): Promise<string[]>;
  /** `<set_key>:<option_key>` answers both members hold. */
  sharedSpecKeys(viewerId: string, targetId: string): Promise<string[]>;
  config(key: string): Promise<unknown>;
}

export interface HiddenProfiles {
  /** Hides `targetId` from the viewer; 'missing' when the target cannot be hidden (404). */
  hide(viewerId: string, targetId: string): Promise<'hidden' | 'missing'>;
  /** Shows `targetId` again; 'missing' only for an unknown member. */
  unhide(viewerId: string, targetId: string): Promise<'shown' | 'missing'>;
}

export interface SpecProfile {
  user_id: string;
  nickname: string;
  age: number;
  is_verified: boolean;
  intention: string | null;
  photo_urls: string[];
  interests: string[];
  bio: string | null;
  distance_band: string | null;
  shared_specs: string[];
}

export interface SpecProfiles {
  view(viewerId: string, targetId: string): Promise<SpecProfile>;
}

export interface HideList {
  hide(viewerId: string, targetId: string): Promise<void>;
  unhide(viewerId: string, targetId: string): Promise<void>;
}

/**
 * The profile, in order of refusal: below the Black Badge 403 `entitlement` (upsell B0; no pending
 * action here, TRX-235 Q2); then 404 for an unknown, hidden, blocked, restricted-from-discovery or
 * (Incognito, not liked by them nor matched) target, never saying which. Opening a profile spends
 * no daily quota (TRX-235 Q5), and a viewer restricted from discovery may still read (Q7).
 * Photos are signed one by one; one that will not sign is left out. Shared specs keep a sensitive
 * set's answer only while both members consent now (`visibleSpecKeys`). The Premium and Gold
 * blocks have no shape yet (P-0425's gap; TRX-235 Q3).
 */
export const createSpecProfiles = (deps: {
  reader: SpecProfileReader;
  signer: CardPhotoSigner;
  consent: SpecConsent;
  restrictions: RestrictionCheck;
}): SpecProfiles => ({
  async view(viewerId, targetId) {
    const role = await deps.reader.role(viewerId);
    if (!role || !canOpenFullProfile(role)) {
      throw new ProblemError('entitlement', { upsell: BLACK_BADGE_UPSELL });
    }
    const row = await deps.reader.profile(viewerId, targetId);
    if (
      !row ||
      !incognitoAllows(row.incognito, row.likedViewerOrMatched) ||
      (await deps.restrictions.restrictedFrom(targetId, 'discovery'))
    ) {
      throw new ProblemError('not_found');
    }
    const photoUrls: string[] = [];
    for (const mediaId of await deps.reader.photoIds(viewerId, targetId)) {
      const signed = await deps.signer.sign({ userId: targetId, mediaId });
      if (signed) photoUrls.push(signed.url);
    }
    const bands = parseDistanceBands(await deps.reader.config('discovery.distance_bands_km'));
    return {
      user_id: row.userId,
      nickname: row.nickname,
      age: row.age,
      is_verified: row.isVerified,
      intention: row.intention,
      photo_urls: photoUrls,
      interests: await deps.reader.interests(viewerId, targetId),
      bio: row.bio,
      distance_band: distanceBand(row.distanceKm, bands),
      shared_specs: await visibleSpecKeys(
        deps.consent,
        viewerId,
        targetId,
        await deps.reader.sharedSpecKeys(viewerId, targetId),
      ),
    };
  },
});

/**
 * Rule 22: hiding removes a person from My Specs only; they are not told; it is reversible (H5).
 * Self, an unknown member or a blocked pair: 404, as the contract declares, revealing nothing.
 */
export const createHideList = (hidden: HiddenProfiles): HideList => ({
  async hide(viewerId, targetId) {
    if ((await hidden.hide(viewerId, targetId)) === 'missing') throw new ProblemError('not_found');
  },
  async unhide(viewerId, targetId) {
    if ((await hidden.unhide(viewerId, targetId)) === 'missing')
      throw new ProblemError('not_found');
  },
});
