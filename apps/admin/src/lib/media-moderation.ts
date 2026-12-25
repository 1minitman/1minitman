import {
  BULK_REFUSED_MEDIA_KINDS,
  FaceMatchSchema,
  MEDIA_BULK_DECIDE_CEILING,
  MEDIA_KINDS,
  MODERATION_TABS,
  type AdminMediaDetailSchema,
  type AdminMediaQueueItemSchema,
  type AdminMediaRejectReasonSchema,
  type AdminModerationQueueItemSchema,
  type AdminPromptQueueItemSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// A13 media and prompt moderation (MOD-04-ADM-01, P-0891; MOD-04 plan rules 16–21, [ADM A13]):
// the URL's filters, what a card says about itself, what may be decided in bulk, and the body of
// a decision. The API holds every rule; these keep the console from offering what it would refuse.

export type QueueItem = z.infer<typeof AdminModerationQueueItemSchema>;
export type MediaItem = z.infer<typeof AdminMediaQueueItemSchema>;
export type PromptItem = z.infer<typeof AdminPromptQueueItemSchema>;
export type MediaDetail = z.infer<typeof AdminMediaDetailSchema>;
export type RejectReason = z.infer<typeof AdminMediaRejectReasonSchema>;
export type ModerationTab = (typeof MODERATION_TABS)[number];
export type MediaKind = (typeof MEDIA_KINDS)[number];
export type FaceMatchState = z.infer<typeof FaceMatchSchema>;
/** A13's face-match filter values (P-0985, GAP-MOD04-55), in the API's order. */
export const FACE_MATCH_STATES = FaceMatchSchema.options;

export interface MediaSearch {
  /** Left out for the default tab, `media`. */
  tab?: Exclude<ModerationTab, 'media'>;
  kind?: MediaKind;
  label?: string;
  country?: string;
  /** P-0985 (GAP-MOD04-55): media tabs only; a prompt has no face. */
  face_match?: FaceMatchState;
  /** P-0985: the upload range, UTC calendar days, both included. */
  uploaded_from?: string;
  uploaded_to?: string;
}

const LABEL = /^[a-z0-9_.-]{1,60}$/;
const COUNTRY = /^[A-Z]{2}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A calendar day that exists, as the API's `CalendarDate` takes it. */
const isDay = (value: unknown): value is string => {
  if (typeof value !== 'string' || !DAY.test(value)) return false;
  // An impossible month or day is an Invalid Date, whose toISOString() throws: never reached.
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

/** The URL keeps only what the API accepts; the default tab is left out. */
export const mediaSearch = (raw: Record<string, unknown>): MediaSearch => {
  const search: MediaSearch = {};
  if (MODERATION_TABS.includes(raw.tab as ModerationTab) && raw.tab !== 'media') {
    search.tab = raw.tab as MediaSearch['tab'];
  }
  if (MEDIA_KINDS.includes(raw.kind as MediaKind)) search.kind = raw.kind as MediaKind;
  if (typeof raw.label === 'string' && LABEL.test(raw.label)) search.label = raw.label;
  if (typeof raw.country === 'string' && COUNTRY.test(raw.country)) search.country = raw.country;
  // The API refuses a face-match state on the prompts tab, and a range that ends before it
  // starts, so the URL never keeps either.
  if (FACE_MATCH_STATES.includes(raw.face_match as FaceMatchState) && search.tab !== 'prompts') {
    search.face_match = raw.face_match as FaceMatchState;
  }
  if (isDay(raw.uploaded_from)) search.uploaded_from = raw.uploaded_from;
  if (isDay(raw.uploaded_to) && !(search.uploaded_from && raw.uploaded_to < search.uploaded_from)) {
    search.uploaded_to = raw.uploaded_to;
  }
  return search;
};

export const tabOf = (search: MediaSearch): ModerationTab => search.tab ?? 'media';

/** The API's query for one page of the current tab. */
export const queueQuery = (search: MediaSearch, cursor?: string) => {
  const query: Record<string, string> = { tab: tabOf(search) };
  if (search.kind) query.kind = search.kind;
  if (search.label) query.label = search.label;
  if (search.country) query.country = search.country;
  if (search.face_match && tabOf(search) !== 'prompts') query.face_match = search.face_match;
  if (search.uploaded_from) query.uploaded_from = search.uploaded_from;
  if (search.uploaded_to) query.uploaded_to = search.uploaded_to;
  if (cursor) query.cursor = cursor;
  return query;
};

export const isMediaFiltered = (search: MediaSearch) =>
  search.kind !== undefined ||
  search.label !== undefined ||
  search.country !== undefined ||
  search.face_match !== undefined ||
  search.uploaded_from !== undefined ||
  search.uploaded_to !== undefined;

/** Labels blurred until the reviewer asks to see the media ([ADM A13] light/dark). */
const SENSITIVE = ['nudity', 'violence'];

const isSensitiveLabel = (name: string) => {
  const lower = name.toLowerCase();
  return SENSITIVE.some((word) => lower === word || lower.startsWith(`${word}.`));
};

/** A media to blur by default: moderation labelled it nudity or violence. */
export const isSensitive = (labels: Record<string, unknown>) =>
  Object.keys(labels).some(isSensitiveLabel);

/** A score in [0, 1] as a whole percentage; anything else is not a score. */
export const percent = (score: unknown): string | null =>
  typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1
    ? `${Math.round(score * 100)}%`
    : null;

/** Each label as text, "nudity 92%" or "transcription: unavailable", sorted by name. */
export const labelTexts = (labels: Record<string, unknown>): string[] =>
  Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => {
      const score = percent(value);
      if (score) return `${name} ${score}`;
      if (typeof value === 'string' && value !== '') return `${name}: ${value}`;
      return name;
    });

const BULK_REFUSED: ReadonlySet<string> = new Set(BULK_REFUSED_MEDIA_KINDS);

/** Rule 20: voice is listened to one at a time, never decided in bulk. */
export const bulkAllowed = (item: Pick<MediaItem, 'media_kind'>) =>
  !BULK_REFUSED.has(item.media_kind);

/** The most one bulk decision takes (the API's own ceiling; its setting may lower it). */
export const BULK_MAX = MEDIA_BULK_DECIDE_CEILING;

/** Kinds shown on a profile, which carry the face and colour CHECKs. */
const PROFILE_KINDS = new Set(['photo', 'clip']);

export type ApproveBlock = 'processing' | 'face' | 'colour' | 'deleted';

/**
 * Why approve would be refused (the database's CHECKs on a live asset, rule 16), so the console
 * says so before sending; `face` once a manual face review says no match. Null: approvable.
 */
export const approveBlock = (
  media: Pick<MediaDetail, 'media_kind' | 'status' | 'face_match' | 'colour_filter_detected'>,
  faceDecision?: 'match' | 'no_match',
): ApproveBlock | null => {
  if (media.status === 'deleted') return 'deleted';
  if (!PROFILE_KINDS.has(media.media_kind)) return null;
  const face = media.face_match === 'manual_review' ? faceDecision : media.face_match;
  if (face === 'pending') return 'processing';
  if (face === 'no_match') return 'face';
  if (media.media_kind === 'photo' && media.colour_filter_detected) return 'colour';
  return null;
};

/** A media waiting on a manual face review takes Match or No match with an approve. */
export const needsFaceDecision = (media: Pick<MediaDetail, 'face_match'>) =>
  media.face_match === 'manual_review';

export type MediaDecision = 'approve' | 'reject' | 'hide' | 'escalate';

export interface DecideForm {
  decision: MediaDecision;
  faceMatch?: 'match' | 'no_match';
  reasonCode?: string;
  reason: string;
}

/** The decide body: a face decision only with an approve on a manual review, a code only to reject. */
export const decideBody = (media: Pick<MediaDetail, 'face_match'>, form: DecideForm) => {
  const body: Record<string, string> = { decision: form.decision, reason: form.reason.trim() };
  if (form.decision === 'approve' && needsFaceDecision(media) && form.faceMatch) {
    body.face_match = form.faceMatch;
  }
  if (form.decision === 'reject' && form.reasonCode) body.reason_code = form.reasonCode;
  return body;
};

export const REASON_MIN = 5;
export const REASON_MAX = 2000;

/** The admin's own reason, as the API bounds it. */
export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= REASON_MIN && length <= REASON_MAX;
};

/** The case reviewers hold: mine when every open case is claimed by me. */
export const claimState = (
  cases: readonly { status: string; claimed_by: string | null }[],
  me: string | undefined,
): 'none' | 'mine' | 'other' | 'unclaimed' => {
  const open = cases.filter((c) => c.status === 'queued' || c.status === 'claimed');
  if (open.length === 0) return 'none';
  if (open.some((c) => c.status === 'claimed' && c.claimed_by !== me)) return 'other';
  if (open.every((c) => c.status === 'claimed' && c.claimed_by === me)) return 'mine';
  return 'unclaimed';
};

/**
 * When to read again so a 5-minute link is replaced before it runs out: 10 seconds early, at
 * least 1 second from now; false when there is no link to keep fresh.
 */
export const refreshIn = (
  expiresAt: string | null | undefined,
  now = Date.now(),
): number | false => {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isNaN(at) ? false : Math.max(1_000, at - 10_000 - now);
};
