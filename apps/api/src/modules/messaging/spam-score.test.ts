import type { DmSpamWeights } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import {
  DAY_BURST,
  FILTER_MIN_SCORE_DEFAULT,
  filterMinScore,
  HOUR_BURST,
  isFiltered,
  MIN_ANSWERED,
  NEW_ACCOUNT_HOURS,
  spamScore,
  WEIGHT_DAY_BURST,
  WEIGHT_DECLINE_SHARE,
  WEIGHT_HOUR_BURST,
  WEIGHT_NEW_ACCOUNT,
  WEIGHT_NOTE_FLAGGED,
  type SpamSignals,
} from './domain/spam-score';

// The Direct Spec spam score (MOD-08-API-08b, P-0782, TRX-557; MOD-08 rule 18): each signal alone,
// the cap, the threshold key, and that no single signal Filters at the seed while two strong ones do.

const settled: SpamSignals = {
  accountAgeHours: 24 * 365,
  sentLastHour: 0,
  sentLastDay: 0,
  answeredRecent: 0,
  declinedRecent: 0,
  noteFlagged: false,
};
const score = (over: Partial<SpamSignals>) => spamScore({ ...settled, ...over });

describe('rule 18: the spam score', () => {
  test('a settled sender scores 0', () => {
    expect(score({})).toBe(0);
  });

  test('each signal alone, at its full strength and part way', () => {
    expect(score({ accountAgeHours: 0 })).toBe(WEIGHT_NEW_ACCOUNT);
    expect(score({ accountAgeHours: NEW_ACCOUNT_HOURS / 2 })).toBe(WEIGHT_NEW_ACCOUNT / 2);
    expect(score({ accountAgeHours: NEW_ACCOUNT_HOURS })).toBe(0);
    expect(score({ sentLastHour: HOUR_BURST })).toBe(WEIGHT_HOUR_BURST);
    expect(score({ sentLastHour: HOUR_BURST * 10 })).toBe(WEIGHT_HOUR_BURST);
    expect(score({ sentLastDay: DAY_BURST })).toBe(WEIGHT_DAY_BURST);
    expect(score({ answeredRecent: 10, declinedRecent: 10 })).toBe(WEIGHT_DECLINE_SHARE);
    expect(score({ answeredRecent: 10, declinedRecent: 5 })).toBe(WEIGHT_DECLINE_SHARE / 2);
    expect(score({ noteFlagged: true })).toBe(WEIGHT_NOTE_FLAGGED);
  });

  test('fewer answered requests than the minimum say nothing', () => {
    expect(score({ answeredRecent: MIN_ANSWERED - 1, declinedRecent: MIN_ANSWERED - 1 })).toBe(0);
    expect(score({ answeredRecent: MIN_ANSWERED, declinedRecent: MIN_ANSWERED })).toBe(
      WEIGHT_DECLINE_SHARE,
    );
  });

  // P-1002 (TRX-778): every number comes from `dm_request.spam_weights`, none from a constant.
  test("the key's numbers are the ones used: each count and each weight", () => {
    const tuned: DmSpamWeights = {
      new_account_hours: 10,
      hour_burst: 2,
      day_burst: 4,
      recent_answer_days: 7,
      min_answered: 2,
      weights: {
        new_account: 0.1,
        hour_burst: 0.3,
        day_burst: 0.4,
        decline_share: 0.6,
        note_flagged: 0.05,
      },
    };
    const at = (over: Partial<SpamSignals>) => spamScore({ ...settled, ...over }, tuned);
    expect(at({ accountAgeHours: 5 })).toBe(0.05);
    expect(at({ accountAgeHours: 10 })).toBe(0);
    expect(at({ sentLastHour: 1 })).toBe(0.15);
    expect(at({ sentLastDay: 2 })).toBe(0.2);
    // Two answered, both declined: under the default minimum of 5 that says nothing; here it counts.
    expect(at({ answeredRecent: 2, declinedRecent: 2 })).toBe(0.6);
    expect(at({ answeredRecent: 1, declinedRecent: 1 })).toBe(0);
    expect(at({ noteFlagged: true })).toBe(0.05);
  });

  test('every signal at once is capped at 1; out-of-range inputs are clamped', () => {
    expect(
      score({
        accountAgeHours: 0,
        sentLastHour: 99,
        sentLastDay: 99,
        answeredRecent: 9,
        declinedRecent: 9,
        noteFlagged: true,
      }),
    ).toBe(1);
    expect(score({ accountAgeHours: Number.NaN, sentLastHour: -3 })).toBe(WEIGHT_NEW_ACCOUNT);
    expect(score({ accountAgeHours: -5 })).toBe(WEIGHT_NEW_ACCOUNT);
  });

  test('at the seed no single signal Filters; two strong ones do', () => {
    const t = FILTER_MIN_SCORE_DEFAULT;
    for (const one of [
      { accountAgeHours: 0 },
      { sentLastHour: 99, sentLastDay: 0 },
      { sentLastDay: 99 },
      { answeredRecent: 9, declinedRecent: 9 },
      { noteFlagged: true },
    ]) {
      expect(isFiltered(score(one), t)).toBe(false);
    }
    expect(isFiltered(score({ noteFlagged: true, accountAgeHours: 0 }), t)).toBe(true);
    expect(isFiltered(score({ noteFlagged: true, answeredRecent: 9, declinedRecent: 9 }), t)).toBe(
      true,
    );
    expect(
      isFiltered(
        score({ sentLastHour: 99, sentLastDay: 99, answeredRecent: 9, declinedRecent: 9 }),
        t,
      ),
    ).toBe(true);
  });

  // Pinned (coordinator, 21 Dec 2026): no single signal Filters a request at the seed. A change to
  // a weight or to the seed must change this test on purpose, and keep the property or be ruled.
  test('pinned: the weights and the seed, and no single signal reaches the seed', () => {
    expect({
      newAccount: WEIGHT_NEW_ACCOUNT,
      hourBurst: WEIGHT_HOUR_BURST,
      dayBurst: WEIGHT_DAY_BURST,
      declineShare: WEIGHT_DECLINE_SHARE,
      noteFlagged: WEIGHT_NOTE_FLAGGED,
      seed: FILTER_MIN_SCORE_DEFAULT,
    }).toEqual({
      newAccount: 0.2,
      hourBurst: 0.25,
      dayBurst: 0.15,
      declineShare: 0.35,
      noteFlagged: 0.5,
      seed: 0.7,
    });
    for (const weight of [
      WEIGHT_NEW_ACCOUNT,
      WEIGHT_HOUR_BURST,
      WEIGHT_DAY_BURST,
      WEIGHT_DECLINE_SHARE,
      WEIGHT_NOTE_FLAGGED,
    ]) {
      expect(weight).toBeLessThan(FILTER_MIN_SCORE_DEFAULT);
    }
    // Velocity is one behaviour seen over two windows: both at full strength still do not Filter.
    expect(score({ sentLastHour: 99, sentLastDay: 99 })).toBeLessThan(FILTER_MIN_SCORE_DEFAULT);
  });
});

describe('dm_request.filter_min_score', () => {
  test('a number from 0 to 1 is used; anything else falls back to the 0.7 seed', () => {
    expect(filterMinScore(0.5)).toBe(0.5);
    expect(filterMinScore(0)).toBe(0);
    expect(filterMinScore(1)).toBe(1);
    for (const bad of [undefined, null, -0.1, 1.1, '0.5', Number.NaN, true]) {
      expect(filterMinScore(bad)).toBe(FILTER_MIN_SCORE_DEFAULT);
    }
  });

  test('the threshold is inclusive; 0 Filters everything, 1 only a full score', () => {
    expect(isFiltered(0.7, 0.7)).toBe(true);
    expect(isFiltered(0.699, 0.7)).toBe(false);
    expect(isFiltered(0, 0)).toBe(true);
    expect(isFiltered(0.999, 1)).toBe(false);
    expect(isFiltered(1, 1)).toBe(true);
  });
});
