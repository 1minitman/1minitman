import {
  MediaDeletedSchema,
  MediaRestoredSchema,
  MediaReviewRequestedSchema,
  MediaSlotsSchema,
  MeEntitlementsSchema,
  type ProfilePatchSchema,
  ProfileSchema,
  STRENGTH_ELEMENTS,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import type { Me } from './settings';
import { dateLocale } from '@/lib/format';

/**
 * D14 My profile (MOD-04-MOB-01, P-0663): what the screen derives from `GET /v1/me`. The member,
 * settings and their query keys are D17's (`./settings`); nothing here calls the API.
 */

export type Tier = 'basic' | 'blackBadge' | 'premium' | 'gold';
export type StrengthElement = (typeof STRENGTH_ELEMENTS)[number];
type MediaSlot = Me['media'][number];

/**
 * The avatar ring's tier (tokens `tier.*`, brand guide section 05): unverified members are basic,
 * a verified member without a plan wears the Black Badge, CLASSIC is premium and SUPER gold.
 */
export const tierOf = (role: Me['role']): Tier => {
  switch (role) {
    case 'CLASSIC':
      return 'premium';
    case 'SUPER':
      return 'gold';
    case 'ACTIVE':
      return 'blackBadge';
    default:
      return 'basic';
  }
};

/** The main photo the member sees, once it has a signed URL; null while there is none. */
export const mainPhoto = (media: readonly MediaSlot[]): MediaSlot | null =>
  media.find((slot) => slot.is_main && slot.kind === 'photo' && slot.url !== null) ?? null;

/**
 * The hint's missing elements in the plan's order (STRENGTH_ELEMENTS). The API picks them by
 * their unearned weight (TRX-069); the screen does not order them by weight, since the weights
 * are an open owner item (GAP-MOD04-03, ruling of 18 Dec 2026).
 */
export const missingInPlanOrder = (hint: readonly StrengthElement[]): StrengthElement[] =>
  STRENGTH_ELEMENTS.filter((element) => hint.includes(element));

// ---- PM1 Edit profile (MOD-04-MOB-01b, P-0664) ----

export type MeEntitlements = z.infer<typeof MeEntitlementsSchema>;
export type SlotKind = MediaSlot['kind'];
export type SlotBadge = 'main' | 'checking' | 'rejected' | 'failed' | 'waiting';

export const ENTITLEMENTS_KEY = ['me', 'entitlements'] as const;

type Call = (
  path: string,
  init?: {
    body?: unknown;
    params?: { header?: Record<string, string>; path?: Record<string, string> };
  },
) => Promise<{ data?: unknown }>;
/** The verbs PM1 uses, as `api` has them (tests pass their own). */
export interface ProfileClient {
  GET: Call;
  PATCH: Call;
  PUT: Call;
  POST: Call;
  DELETE: Call;
}

export interface ProfileCalls {
  entitlements: () => Promise<MeEntitlements>;
  /** `PATCH /v1/me/media/order`: every slot once, in the new order; answers the slots. */
  reorder: (order: string[]) => Promise<MediaSlot[]>;
  /** `PATCH /v1/me/profile` with `If-Match` on the version read (PM3, P-0665); the new profile. */
  updateProfile: (version: number, change: ProfilePatch) => Promise<Profile>;
  /** `PUT /v1/me/nickname` (MOD-03's, reused by PM3: ruling R12). */
  setNickname: (nickname: string) => Promise<void>;
  /** `PUT /v1/me/media/main` (PM2, P-0670): the slots after the change. */
  makeMain: (mediaId: string) => Promise<MediaSlot[]>;
  /** `DELETE /v1/me/media/{id}`: until when it can be restored. */
  remove: (mediaId: string) => Promise<string>;
  /** `POST /v1/me/media/{id}/restore`. */
  restore: (mediaId: string) => Promise<void>;
  /** `POST /v1/media/{id}/review-request`: a human looks at a "Doesn't match you". */
  requestReview: (mediaId: string) => Promise<void>;
}

export type Profile = NonNullable<Me['profile']>;
export type ProfilePatch = z.input<typeof ProfilePatchSchema>;

export const createProfileCalls = (client: ProfileClient): ProfileCalls => ({
  entitlements: async () =>
    parseResponse(MeEntitlementsSchema, (await client.GET('/v1/me/entitlements')).data),
  reorder: async (order) =>
    parseResponse(
      MediaSlotsSchema,
      (await client.PATCH('/v1/me/media/order', { body: { order } })).data,
    ).media,
  updateProfile: async (version, change) =>
    parseResponse(
      ProfileSchema,
      (
        await client.PATCH('/v1/me/profile', {
          params: { header: { 'if-match': `"${version}"` } },
          body: change,
        })
      ).data,
    ),
  setNickname: async (nickname) => {
    await client.PUT('/v1/me/nickname', { body: { nickname } });
  },
  makeMain: async (mediaId) =>
    parseResponse(
      MediaSlotsSchema,
      (await client.PUT('/v1/me/media/main', { body: { media_id: mediaId } })).data,
    ).media,
  remove: async (mediaId) =>
    parseResponse(
      MediaDeletedSchema,
      (await client.DELETE('/v1/me/media/{id}', { params: { path: { id: mediaId } } })).data,
    ).undo_until,
  restore: async (mediaId) => {
    parseResponse(
      MediaRestoredSchema,
      (await client.POST('/v1/me/media/{id}/restore', { params: { path: { id: mediaId } } })).data,
    );
  },
  requestReview: async (mediaId) => {
    parseResponse(
      MediaReviewRequestedSchema,
      (await client.POST('/v1/media/{id}/review-request', { params: { path: { id: mediaId } } }))
        .data,
    );
  },
});

/**
 * What PM2 says about a slot's face check (rule 9, P-0671): no face template yet means no check
 * ran, so the photo is "not yet verified" rather than refused; a mismatch can be sent for review
 * once; a review asked for is waiting.
 */
export type FaceStatus = 'verified' | 'notYetVerified' | 'checking' | 'noMatch' | 'inReview';
export const faceStatus = (slot: MediaSlot): FaceStatus => {
  switch (slot.face_match) {
    case 'match':
      return 'verified';
    case 'not_required':
      return 'notYetVerified';
    case 'no_match':
      return 'noMatch';
    case 'manual_review':
      return 'inReview';
    default:
      return 'checking';
  }
};

/** The app's calls, on the signed member client. */
export const profileCalls = createProfileCalls(api as unknown as ProfileClient);

/** A kind's slot cap from the entitlements (`media.photos_max`, `media.clips_max`); null: none. */
export const slotCap = (entitlements: MeEntitlements, kind: SlotKind): number | null => {
  const value =
    entitlements.entitlements[kind === 'photo' ? 'media.photos_max' : 'media.clips_max'];
  return typeof value === 'number' ? value : null;
};

/**
 * A slot's badge: MAIN for the main photo; CHECKING while the file is in quarantine or processing
 * or its face check is pending; rejected when moderation refused it; failed when processing gave up
 * (P-1054, TRX-830: the server's `failed`, never an endless CHECKING). Otherwise none.
 */
export const slotBadge = (slot: MediaSlot): SlotBadge | null => {
  if (slot.moderation_status === 'rejected') return 'rejected';
  // Its face check and moderation stay pending: processing never finished, so it is not checking.
  if (slot.status === 'failed') return 'failed';
  if (
    slot.status === 'quarantine' ||
    slot.status === 'processing' ||
    slot.face_match === 'pending'
  ) {
    return 'checking';
  }
  // Taken by an upgrade flow above the current cap (P-0886): hidden until the plan is held (P-0924).
  if (slot.hidden_reason === 'pending_upgrade') return 'waiting';
  return slot.is_main ? 'main' : null;
};

/** One kind's slots in position order. */
export const slotsOf = (media: readonly MediaSlot[], kind: SlotKind): MediaSlot[] =>
  media.filter((slot) => slot.kind === kind).sort((a, b) => a.position - b.position);

/**
 * Moves a slot within its kind. The main photo stays first (rule 11): nothing moves into its
 * place and it does not move. Returns null when the move changes nothing.
 */
export const moveSlot = (
  slots: readonly MediaSlot[],
  from: number,
  to: number,
): MediaSlot[] | null => {
  const pinned = slots[0]?.is_main ? 1 : 0;
  const target = Math.min(Math.max(to, pinned), slots.length - 1);
  if (from < pinned || from === target || from >= slots.length) return null;
  const next = [...slots];
  const [moved] = next.splice(from, 1);
  next.splice(target, 0, moved!);
  return next;
};

/** The order `PATCH /v1/me/media/order` takes: every slot once, photos then clips. */
export const orderOf = (photos: readonly MediaSlot[], clips: readonly MediaSlot[]): string[] =>
  [...photos, ...clips].map((slot) => slot.media_id);

/** A day as the member reads it, e.g. "9 January" (PM1's next nickname change). */
export const dayOf = (iso: string, locale: string): string =>
  new Intl.DateTimeFormat(dateLocale(locale), {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(iso));

/** PM1's reads while a file is checked: from 3 s, growing to 30 s at most, for 5 minutes (P-0670). */
export const CHECK_POLL_FIRST_MS = 3000;
export const CHECK_POLL_MAX_MS = 30_000;
export const CHECK_POLL_FOR_MS = 5 * 60_000;

/**
 * When PM1 reads the member again: while a slot is still being checked, the next delay (half the
 * time checked so far, between 3 and 30 s); once nothing is checked, or after 5 minutes, false.
 * No event says the check ended (GAP-MOD04-01). A function of the time alone: TanStack Query asks
 * for the interval several times a cycle, so counting the calls would back off too fast.
 */
export const checkingInterval = (
  media: readonly MediaSlot[],
  since: number | null,
  now: number,
): number | false => {
  if (!media.some((slot) => slotBadge(slot) === 'checking')) return false;
  const elapsed = since === null ? 0 : now - since;
  if (elapsed >= CHECK_POLL_FOR_MS) return false;
  return Math.min(CHECK_POLL_MAX_MS, Math.max(CHECK_POLL_FIRST_MS, elapsed / 2));
};
