import { describe, expect, test } from 'bun:test';
import {
  DM_SPAM_WEIGHTS_DEFAULT,
  DM_SPAM_WEIGHTS_KEY,
  dmSpamWeightsProblem,
  readDmSpamWeights,
} from './dm-spam-weights';

// P-1002 (TRX-778): `dm_request.spam_weights`, one shape for the admin write and the API's read.
describe('dm_request.spam_weights', () => {
  test("the defaults are P-0782's numbers and fit their own shape", () => {
    expect(DM_SPAM_WEIGHTS_DEFAULT).toEqual({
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
    });
    expect(dmSpamWeightsProblem(DM_SPAM_WEIGHTS_KEY, DM_SPAM_WEIGHTS_DEFAULT)).toBeNull();
  });

  test('a write that does not fit is refused: a weight above 1, a count of 0, an extra or missing field, null', () => {
    const d = DM_SPAM_WEIGHTS_DEFAULT;
    for (const value of [
      { ...d, weights: { ...d.weights, decline_share: 1.01 } },
      { ...d, weights: { ...d.weights, new_account: -0.1 } },
      { ...d, min_answered: 0 },
      { ...d, recent_answer_days: 2.5 },
      { ...d, surplus: true },
      { ...d, weights: { new_account: 0.2 } },
      null,
      'x',
    ]) {
      expect(dmSpamWeightsProblem(DM_SPAM_WEIGHTS_KEY, value)).toContain('recent_answer_days');
    }
    expect(dmSpamWeightsProblem('other.key', 'anything')).toBeNull();
  });

  test('a read takes a value that fits; anything else is the defaults, said so', () => {
    const tuned = { ...DM_SPAM_WEIGHTS_DEFAULT, hour_burst: 3 };
    expect(readDmSpamWeights(tuned)).toEqual({ weights: tuned, fitted: true });
    for (const value of [undefined, null, {}, { weights: 1 }]) {
      expect(readDmSpamWeights(value)).toEqual({ weights: DM_SPAM_WEIGHTS_DEFAULT, fitted: false });
    }
  });
});
