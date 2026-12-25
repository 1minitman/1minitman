import { z } from 'zod';

// `dm_request.spam_weights` (P-1002, TRX-778; MOD-08 rule 18; P-0999's survey): the Direct Spec spam
// score's numbers in one JSON key, shaped like `trust.signal_weights`. P-0782 built the signals the
// coordinator chose; the numbers were its own, now the admin's to tune. One shape for the admin write
// (a value that does not fit is refused, 422) and the API's read (a value that does not fit, or
// none, scores with the coded defaults below). The bounds inside the key are sanity bounds (TRX-775
// class 5), not product values.

export const DM_SPAM_WEIGHTS_KEY = 'dm_request.spam_weights';

const weight = z.number().min(0).max(1);
const whole = (min: number, max: number) => z.number().int().min(min).max(max);

export const DmSpamWeightsSchema = z.strictObject({
  /** An account younger than this many hours adds some of `weights.new_account`. */
  new_account_hours: whole(1, 24 * 90),
  /** Direct Specs within one hour that make the whole of `weights.hour_burst`. */
  hour_burst: whole(1, 100),
  /** Direct Specs within 24 hours that make the whole of `weights.day_burst`. */
  day_burst: whole(1, 1000),
  /** How far back the decline share looks, in days. */
  recent_answer_days: whole(1, 365),
  /** Answered requests below this say nothing: the decline share counts as 0. */
  min_answered: whole(1, 1000),
  /** Each signal's weight in [0, 1]; the score is their sum, capped at 1. */
  weights: z.strictObject({
    new_account: weight,
    hour_burst: weight,
    day_burst: weight,
    decline_share: weight,
    note_flagged: weight,
  }),
});
export type DmSpamWeights = z.infer<typeof DmSpamWeightsSchema>;

/** P-0782's numbers, the key's seed (migration 0285) and the read's fallback. */
export const DM_SPAM_WEIGHTS_DEFAULT: DmSpamWeights = {
  new_account_hours: 168,
  hour_burst: 5,
  day_burst: 12,
  recent_answer_days: 30,
  min_answered: 5,
  weights: {
    new_account: 0.2,
    hour_burst: 0.25,
    day_burst: 0.15,
    decline_share: 0.35,
    note_flagged: 0.5,
  },
};

/** A field error for a value written to `dm_request.spam_weights`, or null when it fits (or is another key). */
export const dmSpamWeightsProblem = (key: string, value: unknown): string | null =>
  key !== DM_SPAM_WEIGHTS_KEY || DmSpamWeightsSchema.safeParse(value).success
    ? null
    : 'Expected {new_account_hours, hour_burst, day_burst, recent_answer_days, min_answered: whole numbers; weights: {new_account, hour_burst, day_burst, decline_share, note_flagged}: each 0–1}';

/** The stored value when it fits; otherwise the defaults (`fitted` says which). */
export const readDmSpamWeights = (value: unknown): { weights: DmSpamWeights; fitted: boolean } => {
  const parsed = DmSpamWeightsSchema.safeParse(value);
  return parsed.success
    ? { weights: parsed.data, fitted: true }
    : { weights: DM_SPAM_WEIGHTS_DEFAULT, fitted: false };
};
