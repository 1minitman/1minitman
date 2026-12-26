import type { ServedRecorder } from './served-recorder';
import { ProblemError } from '../../../platform/errors';
import type { PhotoVariantUrls } from '../../member-profile/application/photo-variants';
import type { CursorCodec } from '../../../platform/pagination';
import { distanceBand, parseDistanceBands } from '../domain/deck';
import { canOpenFullProfile, incognitoAllows } from '../domain/spec-profile';
import { BLACK_BADGE_UPSELL } from './reactions';
import {
  signCardPhoto,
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

/** One approved prompt answer as the reader returns it (P-0786). */
export interface SpecPromptRow {
  /** `prompt_answers.id` (P-0839). */
  id: string;
  position: number;
  promptId: number;
  textKey: string;
  kind: 'text' | 'voice';
  text: string | null;
  mediaId: string | null;
  voiceDurationMs: number | null;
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
  /** P-0786: the target's first shown clip (approved, active), or null; as the viewer (RLS). */
  clip(
    viewerId: string,
    targetId: string,
  ): Promise<{ mediaId: string; durationMs: number | null } | null>;
  /** P-0786: the target's approved, live prompt answers in position order; as the viewer (RLS). */
  prompts(viewerId: string, targetId: string): Promise<SpecPromptRow[]>;
  config(key: string): Promise<unknown>;
}

export interface HiddenProfiles {
  /** Hides `targetId` from the viewer; 'missing' when the target cannot be hidden (404). */
  hide(viewerId: string, targetId: string): Promise<'hidden' | 'missing'>;
  /** Shows `targetId` again; 'missing' only for an unknown member. */
  unhide(viewerId: string, targetId: string): Promise<'shown' | 'missing'>;
  /**
   * H5's hidden list (P-0752): the viewer's rows newest first by `(created_at, hidden_user_id)`,
   * after `cursor`; nickname and main photo only for someone still shown to the viewer (RLS).
   */
  list(
    viewerId: string,
    input: { cursor: { key: string; id: string } | null; limit: number },
  ): Promise<HiddenRow[]>;
}

/** One hidden member as stored; `key` is `created_at` in microseconds, the cursor's key. */
export interface HiddenRow {
  userId: string;
  hiddenAt: string;
  key: string;
  nickname: string | null;
  mainPhotoMediaId: string | null;
}

export interface SpecProfile {
  user_id: string;
  nickname: string;
  age: number;
  is_verified: boolean;
  intention: string | null;
  photo_urls: string[];
  /** P-1106: per entry of `photo_urls`, in its order, the media id and named sizes. */
  photo_variants_list: ({ media_id: string } & PhotoVariantUrls)[];
  interests: string[];
  bio: string | null;
  distance_band: string | null;
  shared_specs: string[];
  /** P-0786: the first shown clip, signed, or null. */
  clip: { url: string; url_expires_at: string; duration_ms: number | null } | null;
  /** P-0786: the approved prompt answers in position order (a voice one only when it signs). */
  prompts: {
    id: string;
    position: number;
    prompt_id: number;
    text_key: string;
    kind: 'text' | 'voice';
    text: string | null;
    voice_url: string | null;
    voice_url_expires_at: string | null;
    voice_duration_ms: number | null;
  }[];
}

export interface SpecProfiles {
  view(viewerId: string, targetId: string): Promise<SpecProfile>;
}

export interface HideList {
  hide(viewerId: string, targetId: string): Promise<void>;
  unhide(viewerId: string, targetId: string): Promise<void>;
  /** `GET /v1/me/hidden` (P-0752, TRX-529): one page of H5's hidden list. */
  list(
    viewerId: string,
    query: { limit: number; cursor?: string | undefined },
  ): Promise<{
    items: {
      user_id: string;
      nickname: string | null;
      photo_url: string | null;
      photo_url_expires_at: string | null;
      hidden_at: string;
    }[];
    next_cursor: string | null;
    prev_cursor: null;
    has_more: boolean;
  }>;
}

/** What the hidden list needs beyond the store: its cursor codec and the card photo signer. */
export interface HideListDeps {
  codec: CursorCodec;
  /** Absent (no variants bucket): no photo, as the other card lists do. */
  signer?: CardPhotoSigner;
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
/**
 * Rule 18 (P-0786): the first shown clip, signed by the card signer, which signs only an active,
 * approved, shown clip of the target; null when there is none or it will not sign.
 */
const signedClip = async (
  deps: { reader: SpecProfileReader; signer: CardPhotoSigner },
  viewerId: string,
  targetId: string,
) => {
  const clip = await deps.reader.clip(viewerId, targetId);
  if (!clip) return null;
  const signed = await deps.signer.sign({ userId: targetId, mediaId: clip.mediaId });
  return signed
    ? { url: signed.url, url_expires_at: signed.expiresAt, duration_ms: clip.durationMs }
    : null;
};

/**
 * Rule 18 (P-0786): the approved answers in order; a voice answer whose recording will not sign
 * (still processing, not approved) is left out rather than shown without its sound.
 */
const signedPrompts = async (
  deps: { reader: SpecProfileReader; signer: CardPhotoSigner },
  viewerId: string,
  targetId: string,
) => {
  const out = [];
  for (const row of await deps.reader.prompts(viewerId, targetId)) {
    if (row.kind === 'text') {
      out.push({
        id: row.id,
        position: row.position,
        prompt_id: row.promptId,
        text_key: row.textKey,
        kind: 'text' as const,
        text: row.text,
        voice_url: null,
        voice_url_expires_at: null,
        voice_duration_ms: null,
      });
      continue;
    }
    const signed = row.mediaId
      ? await deps.signer.sign({ userId: targetId, mediaId: row.mediaId })
      : null;
    if (!signed) continue;
    out.push({
      id: row.id,
      position: row.position,
      prompt_id: row.promptId,
      text_key: row.textKey,
      kind: 'voice' as const,
      text: null,
      voice_url: signed.url,
      voice_url_expires_at: signed.expiresAt,
      voice_duration_ms: row.voiceDurationMs,
    });
  }
  return out;
};

export const createSpecProfiles = (deps: {
  reader: SpecProfileReader;
  signer: CardPhotoSigner;
  consent: SpecConsent;
  restrictions: RestrictionCheck;
  /** GAP-MOD07-20 (P-0775): a profile opened joins the served set, so a reaction from D4 is accepted. */
  served?: ServedRecorder;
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
    // P-1106: each signed photo's media id and named sizes, in the order of `photo_urls`.
    const photoVariants: SpecProfile['photo_variants_list'] = [];
    for (const mediaId of await deps.reader.photoIds(viewerId, targetId)) {
      // One shown/approved check per photo for the main URL and its sizes.
      const signed = await signCardPhoto(deps.signer, targetId, mediaId);
      if (!signed) continue;
      photoUrls.push(signed.url);
      photoVariants.push({ media_id: mediaId, ...signed.variants });
    }
    const bands = parseDistanceBands(await deps.reader.config('discovery.distance_bands_km'));
    await deps.served?.record(viewerId, [row.userId]);
    return {
      user_id: row.userId,
      nickname: row.nickname,
      age: row.age,
      is_verified: row.isVerified,
      intention: row.intention,
      photo_urls: photoUrls,
      photo_variants_list: photoVariants,
      interests: await deps.reader.interests(viewerId, targetId),
      bio: row.bio,
      distance_band: distanceBand(row.distanceKm, bands),
      shared_specs: await visibleSpecKeys(
        deps.consent,
        viewerId,
        targetId,
        await deps.reader.sharedSpecKeys(viewerId, targetId),
      ),
      clip: await signedClip(deps, viewerId, targetId),
      prompts: await signedPrompts(deps, viewerId, targetId),
    };
  },
});

/**
 * Rule 22: hiding removes a person from My Specs only; they are not told; it is reversible (H5).
 * Self, an unknown member or a blocked pair: 404, as the contract declares, revealing nothing.
 */
export const createHideList = (hidden: HiddenProfiles, deps: HideListDeps): HideList => ({
  async hide(viewerId, targetId) {
    if ((await hidden.hide(viewerId, targetId)) === 'missing') throw new ProblemError('not_found');
  },
  async unhide(viewerId, targetId) {
    if ((await hidden.unhide(viewerId, targetId)) === 'missing')
      throw new ProblemError('not_found');
  },
  async list(viewerId, query) {
    const at = deps.codec.decode(query.cursor);
    const found = await hidden.list(viewerId, {
      cursor: at ? { key: at.key, id: at.id } : null,
      limit: query.limit + 1,
    });
    const more = found.length > query.limit;
    const rows = found.slice(0, query.limit);
    const items = await Promise.all(
      rows.map(async (row) => {
        // A photo that will not sign is left out, as on every card list.
        const signed =
          deps.signer && row.mainPhotoMediaId
            ? await deps.signer
                .sign({ userId: row.userId, mediaId: row.mainPhotoMediaId })
                .catch(() => null)
            : null;
        return {
          user_id: row.userId,
          nickname: row.nickname,
          photo_url: signed?.url ?? null,
          photo_url_expires_at: signed?.expiresAt ?? null,
          hidden_at: row.hiddenAt,
        };
      }),
    );
    const last = rows.at(-1);
    return {
      items,
      next_cursor:
        more && last ? deps.codec.encode({ key: last.key, id: last.userId, toward: 'next' }) : null,
      prev_cursor: null,
      has_more: more,
    };
  },
});

/** The hidden list's cursor: newest first by when the member was hidden. */
export const HIDDEN_LIST = { list: 'member.hidden', sort: 'created_at:desc' } as const;
