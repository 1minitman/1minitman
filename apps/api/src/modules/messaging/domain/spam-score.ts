import { DM_SPAM_WEIGHTS_DEFAULT, type DmSpamWeights } from '@1minitman/contracts';

/**
 * The Direct Spec spam score (MOD-08-API-08b, P-0782, TRX-557; MOD-08 rule 18; closes
 * GAP-MOD08-32). A request whose score reaches `dm_request.filter_min_score` lands in the
 * recipient's Filtered list instead of Pending. Nothing is refused: a Filtered request can still be
 * accepted (P-0452), and the score is stored on `dm_requests.spam_score` for staff, never shown to
 * members.
 *
 * Signals are the sender's own behaviour on the service only (coordinator, 21 Dec 2026): account
 * age, Direct Spec velocity, how recipients answered the sender's recent requests, and a non-blocking
 * contact or money match on the note (the rule 14 abuse rules on the `dm_note` surface). No profile
 * trait and nothing consent-gated is read. Pure: the facts come in as `SpamSignals`.
 */

export interface SpamSignals {
  /** Hours since the sender's account was created. */
  accountAgeHours: number;
  /** Direct Specs the sender sent in the last hour, before this one. */
  sentLastHour: number;
  /** Direct Specs the sender sent in the last 24 hours, before this one. */
  sentLastDay: number;
  /** The sender's Direct Specs answered in the last `recent_answer_days` (accepted, declined or blocked). */
  answeredRecent: number;
  /** Of those, the ones declined or answered with a block. */
  declinedRecent: number;
  /** A `warn_receiver` or `flag` abuse rule matched the note (a `block_inline` match refuses it first). */
  noteFlagged: boolean;
}

/**
 * The numbers: `dm_request.spam_weights` (P-1002, TRX-778), read by the caller; P-0782's values are
 * its seed and the fallback (`DM_SPAM_WEIGHTS_DEFAULT`). The weights add up to more than 1 and the
 * score is capped at 1, so at those values no single signal Filters a request at the 0.7 seed, but
 * any two strong ones do. The names below are those defaults, kept for readers of this file.
 */
export const NEW_ACCOUNT_HOURS = DM_SPAM_WEIGHTS_DEFAULT.new_account_hours;
export const HOUR_BURST = DM_SPAM_WEIGHTS_DEFAULT.hour_burst;
export const DAY_BURST = DM_SPAM_WEIGHTS_DEFAULT.day_burst;
export const RECENT_ANSWER_DAYS = DM_SPAM_WEIGHTS_DEFAULT.recent_answer_days;
export const MIN_ANSWERED = DM_SPAM_WEIGHTS_DEFAULT.min_answered;
export const WEIGHT_NEW_ACCOUNT = DM_SPAM_WEIGHTS_DEFAULT.weights.new_account;
export const WEIGHT_HOUR_BURST = DM_SPAM_WEIGHTS_DEFAULT.weights.hour_burst;
export const WEIGHT_DAY_BURST = DM_SPAM_WEIGHTS_DEFAULT.weights.day_burst;
export const WEIGHT_DECLINE_SHARE = DM_SPAM_WEIGHTS_DEFAULT.weights.decline_share;
export const WEIGHT_NOTE_FLAGGED = DM_SPAM_WEIGHTS_DEFAULT.weights.note_flagged;

/** `dm_request.filter_min_score`'s seed (migration 0226), used when the key has no usable value. */
export const FILTER_MIN_SCORE_DEFAULT = 0.7;
export const FILTER_MIN_SCORE_KEY = 'dm_request.filter_min_score';

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** The score in [0, 1], rounded to three decimal places. */
export const spamScore = (
  signals: SpamSignals,
  numbers: DmSpamWeights = DM_SPAM_WEIGHTS_DEFAULT,
): number => {
  const { weights } = numbers;
  const newAccount = 1 - clamp01(signals.accountAgeHours / numbers.new_account_hours);
  const hourBurst = clamp01(signals.sentLastHour / numbers.hour_burst);
  const dayBurst = clamp01(signals.sentLastDay / numbers.day_burst);
  const declineShare =
    signals.answeredRecent >= numbers.min_answered
      ? clamp01(signals.declinedRecent / signals.answeredRecent)
      : 0;
  const total =
    weights.new_account * newAccount +
    weights.hour_burst * hourBurst +
    weights.day_burst * dayBurst +
    weights.decline_share * declineShare +
    weights.note_flagged * (signals.noteFlagged ? 1 : 0);
  return Math.round(clamp01(total) * 1000) / 1000;
};

/** The threshold from `dm_request.filter_min_score`: a number in [0, 1], else the seed. */
export const filterMinScore = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : FILTER_MIN_SCORE_DEFAULT;

/** Rule 18: likely spam lands in Filtered. Placement only; the request is still sent. */
export const isFiltered = (score: number, threshold: number): boolean => score >= threshold;
