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
  /** The sender's Direct Specs answered in the last `RECENT_ANSWER_DAYS` (accepted, declined or blocked). */
  answeredRecent: number;
  /** Of those, the ones declined or answered with a block. */
  declinedRecent: number;
  /** A `warn_receiver` or `flag` abuse rule matched the note (a `block_inline` match refuses it first). */
  noteFlagged: boolean;
}

/** An account younger than this adds some of `WEIGHT_NEW_ACCOUNT`, falling to none at this age. */
export const NEW_ACCOUNT_HOURS = 7 * 24;
/** Sending this many Direct Specs within one hour is a burst: the whole of `WEIGHT_HOUR_BURST`. */
export const HOUR_BURST = 5;
/** This many within 24 hours is the whole of `WEIGHT_DAY_BURST` (the weekly limit is 20). */
export const DAY_BURST = 12;
/** How far back the decline share looks, in days. */
export const RECENT_ANSWER_DAYS = 30;
/** Fewer answered requests than this say nothing about the sender: the decline share counts as 0. */
export const MIN_ANSWERED = 5;

/**
 * The weights add up to more than 1 and the score is capped at 1, so no single signal Filters a
 * request at the 0.7 seed, but any two strong ones do.
 */
/** A brand-new account sending Direct Specs is a common spam shape, but weak alone. */
export const WEIGHT_NEW_ACCOUNT = 0.2;
/** A burst within one hour: copy-and-paste sending. */
export const WEIGHT_HOUR_BURST = 0.25;
/** Many in one day, even when spread out. */
export const WEIGHT_DAY_BURST = 0.15;
/** Recipients turned down most of the sender's recent requests: the strongest behavioural signal. */
export const WEIGHT_DECLINE_SHARE = 0.35;
/** The note matched a contact-detail or money rule (rule 14's set) without being blocked. */
export const WEIGHT_NOTE_FLAGGED = 0.5;

/** `dm_request.filter_min_score`'s seed (migration 0226), used when the key has no usable value. */
export const FILTER_MIN_SCORE_DEFAULT = 0.7;
export const FILTER_MIN_SCORE_KEY = 'dm_request.filter_min_score';

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** The score in [0, 1], rounded to three decimal places. */
export const spamScore = (signals: SpamSignals): number => {
  const newAccount = 1 - clamp01(signals.accountAgeHours / NEW_ACCOUNT_HOURS);
  const hourBurst = clamp01(signals.sentLastHour / HOUR_BURST);
  const dayBurst = clamp01(signals.sentLastDay / DAY_BURST);
  const declineShare =
    signals.answeredRecent >= MIN_ANSWERED
      ? clamp01(signals.declinedRecent / signals.answeredRecent)
      : 0;
  const total =
    WEIGHT_NEW_ACCOUNT * newAccount +
    WEIGHT_HOUR_BURST * hourBurst +
    WEIGHT_DAY_BURST * dayBurst +
    WEIGHT_DECLINE_SHARE * declineShare +
    WEIGHT_NOTE_FLAGGED * (signals.noteFlagged ? 1 : 0);
  return Math.round(clamp01(total) * 1000) / 1000;
};

/** The threshold from `dm_request.filter_min_score`: a number in [0, 1], else the seed. */
export const filterMinScore = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : FILTER_MIN_SCORE_DEFAULT;

/** Rule 18: likely spam lands in Filtered. Placement only; the request is still sent. */
export const isFiltered = (score: number, threshold: number): boolean => score >= threshold;
