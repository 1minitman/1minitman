import {
  MEDIA_MAX_BYTES_CEILING,
  MEDIA_UPLOAD_KINDS,
  type MediaUploadKind,
} from '@1minitman/contracts';

// The member's media (MOD-04-API-04; MOD-04 plan §4.3 rules 6–13; TRX-204). Pure: the limits from
// remote config, and the slot arithmetic of order, main and delete.

export type SlotKind = 'photo' | 'clip';

/** A photo or clip takes a profile slot; a voice prompt is referenced by a prompt answer. */
export const isSlotted = (kind: string): kind is SlotKind => kind === 'photo' || kind === 'clip';

/** `profile_media.position` is 1–20 [SQL]: no plan may hold more slots of one kind. */
export const MAX_SLOTS = 20;

/** The life bounds of `media.upload.url_ttl_seconds` (its seeded min and max). */
export const URL_TTL_RANGE = { min: 60, max: 3600 } as const;

export interface UploadLimits {
  mimeTypes: Record<MediaUploadKind, readonly string[]>;
  maxBytes: Record<MediaUploadKind, number>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `media.upload.mime_types` and `media.upload.max_bytes` (GAP-MOD04-10), or null when either is
 * not set or not of its shape: then nothing is signed (503), since no limit is invented. A size
 * above the schema's ceiling is held at the ceiling.
 */
export const parseUploadLimits = (mimeTypes: unknown, maxBytes: unknown): UploadLimits | null => {
  if (!isRecord(mimeTypes) || !isRecord(maxBytes)) return null;
  const limits: UploadLimits = { mimeTypes: {}, maxBytes: {} } as UploadLimits;
  for (const kind of MEDIA_UPLOAD_KINDS) {
    const types = mimeTypes[kind];
    const bytes = maxBytes[kind];
    if (!Array.isArray(types) || !types.every((type) => typeof type === 'string')) return null;
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 1) return null;
    limits.mimeTypes[kind] = types.map((type: string) => type.trim().toLowerCase());
    limits.maxBytes[kind] = Math.min(bytes, MEDIA_MAX_BYTES_CEILING);
  }
  return limits;
};

/** A whole number from config, or `fallback` when the key is not set or not one. */
export const wholeNumber = (value: unknown, fallback: number, min = 0): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min ? value : fallback;

/** The URL life, held inside its seeded range. */
export const urlTtlSeconds = (value: unknown, fallback: number): number =>
  Math.min(URL_TTL_RANGE.max, Math.max(URL_TTL_RANGE.min, wholeNumber(value, fallback, 1)));

/** One slot as the arithmetic needs it. */
export interface SlotRef {
  media_id: string;
  kind: SlotKind;
  position: number;
  is_main: boolean;
}

/** The member's slots of one kind, by position. */
export const slotsOf = <T extends SlotRef>(slots: readonly T[], kind: SlotKind): T[] =>
  slots.filter((slot) => slot.kind === kind).sort((a, b) => a.position - b.position);

export type OrderPlan =
  | { outcome: 'ok'; photo: string[]; clip: string[] }
  | { outcome: 'not_the_slots' }
  | { outcome: 'main_moved' };

/**
 * `PATCH /v1/me/media/order`: `order` must be exactly the member's slots; each kind keeps the
 * order its ids appear in. While a main photo exists it must stay the first photo (rule 11).
 */
export const planOrder = (slots: readonly SlotRef[], order: readonly string[]): OrderPlan => {
  const byId = new Map(slots.map((slot) => [slot.media_id, slot]));
  if (order.length !== slots.length || new Set(order).size !== order.length) {
    return { outcome: 'not_the_slots' };
  }
  if (!order.every((id) => byId.has(id))) return { outcome: 'not_the_slots' };
  const photo = order.filter((id) => byId.get(id)?.kind === 'photo');
  const clip = order.filter((id) => byId.get(id)?.kind === 'clip');
  const main = slots.find((slot) => slot.is_main);
  if (main && photo[0] !== main.media_id) return { outcome: 'main_moved' };
  return { outcome: 'ok', photo, clip };
};

/**
 * `PUT /v1/me/media/main`: the photos in their new order. The new main takes slot 1 and the
 * photo that held slot 1 takes the new main's old place; every other photo stays.
 */
export const planMain = (photos: readonly SlotRef[], mediaId: string): string[] => {
  const ids = slotsOf(photos, 'photo').map((slot) => slot.media_id);
  const from = ids.indexOf(mediaId);
  if (from <= 0) return ids;
  [ids[0], ids[from]] = [ids[from]!, ids[0]!];
  return ids;
};

/** True when the ids are already the slots' order (nothing to write). */
export const sameOrder = (slots: readonly SlotRef[], ids: readonly string[]): boolean =>
  slots.length === ids.length && slots.every((slot, index) => slot.media_id === ids[index]);
