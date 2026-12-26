import type { FaceMatchResult, ModerationResult, ProcessedKind } from './ports';

/*
 * Where a processed upload ends (MOD-04 plan §4.3 rules 9, 10, 13; [SQL] CHECKs on media_assets):
 *
 * - over its length limit (a clip above `media.clip_max_seconds`, a recording above
 *   `intro.voice_max_seconds`; the schema's 30 s and 20 s hold even if config says more): rejected;
 * - a timed kind (clip, voice) whose length was not measured, when a length is required
 *   (production; P-1054, TRX-830, M5): rejected as `duration_unknown`, since its limit cannot be
 *   checked. Outside production the staging placeholder never measures, so it passes (the job
 *   logs a warning);
 * - moderation rejected, or a photo with a colour filter: rejected;
 * - a face that does not match: no slot, waiting for the member's review request (rule 10);
 * - a face for manual review or flagged moderation: waiting, with a case for each (A13); the slot
 *   is kept but hidden for moderation (a main photo's row is left as it is: the CHECK forbids
 *   hiding it, and nothing but `active` media is shown), so A13 clears, deletes or hides it;
 * - otherwise active (face `match` or `not_required`, moderation approved).
 *
 * Waiting assets stay `processing`; the pipeline poller skips them because their face match and
 * moderation are no longer pending.
 */

export const SCHEMA_CLIP_MAX_MS = 30_000;
export const SCHEMA_VOICE_MAX_MS = 20_000;

export type CaseKind = 'media_review' | 'face_mismatch_review';

export interface Outcome {
  status: 'active' | 'rejected' | 'processing';
  /** Remove the asset's profile_media slot (rule 10, and every rejection). */
  removeSlot: boolean;
  /** Keep the slot hidden for moderation while A13 decides (not for a main photo). */
  hideSlot: boolean;
  cases: CaseKind[];
  reason:
    | 'active'
    | 'too_long'
    | 'duration_unknown'
    | 'moderation_rejected'
    | 'colour_filter'
    | 'face_no_match'
    | 'review';
  /**
   * A chat image moderation rejected (P-0804): unusable, no case, but one `chat_image_rejected`
   * rule hit (migration 0229, action flag), so repeated rejections feed the pattern rules.
   */
  abuseHit?: true;
}

export interface DecideInput {
  kind: ProcessedKind;
  durationMs: number | null;
  /** From remote config, in seconds. */
  clipMaxSeconds: number;
  voiceMaxSeconds: number;
  /** `chat.voice_max_seconds` (0084): a chat voice note's limit; the schema sets none. */
  chatVoiceMaxSeconds: number;
  face: FaceMatchResult;
  moderation: ModerationResult;
  colourFilterDetected: boolean;
  /**
   * A timed kind must have a measured length (P-1054, M5): true in production, where a real
   * transcoder measures; false elsewhere, where the placeholder cannot.
   */
  durationRequired: boolean;
}

export const lengthLimitMs = (
  input: Pick<DecideInput, 'kind' | 'clipMaxSeconds' | 'voiceMaxSeconds' | 'chatVoiceMaxSeconds'>,
) => {
  if (input.kind === 'clip') return Math.min(input.clipMaxSeconds * 1000, SCHEMA_CLIP_MAX_MS);
  if (input.kind === 'voice_prompt' || input.kind === 'voice_intro')
    return Math.min(input.voiceMaxSeconds * 1000, SCHEMA_VOICE_MAX_MS);
  if (input.kind === 'chat_voice') return input.chatVoiceMaxSeconds * 1000;
  return null;
};

export const decide = (input: DecideInput): Outcome => {
  const limit = lengthLimitMs(input);
  if (limit !== null && input.durationMs !== null && input.durationMs > limit) {
    return { status: 'rejected', removeSlot: true, hideSlot: false, cases: [], reason: 'too_long' };
  }
  if (limit !== null && input.durationMs === null && input.durationRequired) {
    return {
      status: 'rejected',
      removeSlot: true,
      hideSlot: false,
      cases: [],
      reason: 'duration_unknown',
    };
  }
  if (input.moderation === 'rejected') {
    return {
      status: 'rejected',
      removeSlot: true,
      hideSlot: false,
      cases: [],
      reason: 'moderation_rejected',
      ...(input.kind === 'chat_image' ? { abuseHit: true as const } : {}),
    };
  }
  if (input.kind === 'photo' && input.colourFilterDetected) {
    return {
      status: 'rejected',
      removeSlot: true,
      hideSlot: false,
      cases: [],
      reason: 'colour_filter',
    };
  }
  if (input.face === 'no_match') {
    return {
      status: 'processing',
      removeSlot: true,
      hideSlot: false,
      cases: [],
      reason: 'face_no_match',
    };
  }
  const cases: CaseKind[] = [];
  if (input.moderation === 'flagged') cases.push('media_review');
  if (input.face === 'manual_review') cases.push('face_mismatch_review');
  if (cases.length > 0) {
    return { status: 'processing', removeSlot: false, hideSlot: true, cases, reason: 'review' };
  }
  return { status: 'active', removeSlot: false, hideSlot: false, cases: [], reason: 'active' };
};

/** What the purge does with a settled asset (P-1054, TRX-830, M2): the reason and its days key. */
export type PurgeReason =
  | 'pipeline_rejected'
  | 'moderation_rejected'
  | 'moderation_hidden'
  | 'face_no_match'
  | 'chat_released'
  | 'pipeline_failed';

export interface PurgePlan {
  reason: PurgeReason;
  /** The `remote_config` key holding the days until the purge. */
  daysKey: string;
  /** Used when the key is missing or not a whole number above 0. */
  fallbackDays: number;
}

/** 1MM-DB-06 is silent on these periods: the owner's and counsel's (coordinator, 26 Dec 2026). */
export const MODERATION_PURGE_DAYS = {
  key: 'media.moderation_purge_days',
  fallback: 180,
  min: 1,
  max: 730,
} as const;
export const FACE_NO_MATCH_PURGE_DAYS = {
  key: 'media.face_no_match_purge_days',
  fallback: 30,
  min: 1,
  max: 365,
} as const;

/**
 * The purge a pipeline outcome schedules: a rejection (too long, no length, moderation, colour
 * filter) is kept `media.moderation_purge_days` for a complaint or appeal, then purged; a face that
 * does not match `media.face_no_match_purge_days`, unless the member asks for a review (the open case
 * holds it). An active asset, or one waiting for a person, schedules none.
 */
export const purgePlanOf = (outcome: Pick<Outcome, 'status' | 'reason'>): PurgePlan | null => {
  if (outcome.status === 'rejected') {
    return {
      reason: 'pipeline_rejected',
      daysKey: MODERATION_PURGE_DAYS.key,
      fallbackDays: MODERATION_PURGE_DAYS.fallback,
    };
  }
  if (outcome.reason === 'face_no_match') {
    return {
      reason: 'face_no_match',
      daysKey: FACE_NO_MATCH_PURGE_DAYS.key,
      fallbackDays: FACE_NO_MATCH_PURGE_DAYS.fallback,
    };
  }
  return null;
};
