import { SANCTION_CATEGORIES, type SanctionsLadder } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import {
  isSanctionCategory,
  LADDER_KEY,
  ladderExecutor,
  offLadder,
  parseStoredLadder,
  stripLadderDocs,
  suggestStep,
} from './index';

// The sanctions ladder without a database (MOD-09-API-08, P-0494; rules 26–27; TRX-284).

const ladderOf = (steps: SanctionsLadder['categories'][keyof SanctionsLadder['categories']]) =>
  ({
    version: 3,
    categories: Object.fromEntries(SANCTION_CATEGORIES.map((c) => [c, steps])),
  }) as SanctionsLadder;

describe('the stored ladder', () => {
  test("GAP-MOD09-58: the seed's documentation members are stripped, so the seed parses", () => {
    const seed = {
      ...ladderOf({ lookback_days: null, steps: [] }),
      step_shape: { action: 'warn | restrict | suspend | ban' },
      reason_codes: 'decision_reasons (domain sanction)',
    };
    expect(stripLadderDocs(seed)).not.toHaveProperty('step_shape');
    expect(stripLadderDocs(seed)).not.toHaveProperty('reason_codes');
    expect(parseStoredLadder(seed)?.version).toBe(3);
    // Anything else that is not a ladder stays unreadable.
    expect(parseStoredLadder({ version: 1 })).toBeNull();
    expect(parseStoredLadder(null)).toBeNull();
    expect(stripLadderDocs([1])).toEqual([1]);
    expect(stripLadderDocs('x')).toBe('x');
  });

  test('categories are the contract’s', () => {
    expect(isSanctionCategory('harass')).toBe(true);
    expect(isSanctionCategory('nonsense')).toBe(false);
    expect(isSanctionCategory(null)).toBe(false);
  });
});

describe('the ladder executor', () => {
  test('it changes the ladder key and nothing else', async () => {
    const refused = await ladderExecutor.check!({} as never, 'notifications.quiet_start', {
      ladder: {} as never,
    });
    expect(refused).toEqual({
      code: 'illegal_state',
      details: { detail: 'Only the sanctions ladder changes here.' },
    });
    expect(
      await ladderExecutor.check!({} as never, LADDER_KEY, { ladder: {} as never }),
    ).toBeNull();
    expect(
      await ladderExecutor.current({} as never, 'notifications.quiet_start', {} as never),
    ).toBeNull();
    expect(ladderExecutor.parse({ ladder: { version: 1 } })).toBeNull();
  });
});

describe('rule 26: the suggestion', () => {
  const ladder = ladderOf({
    lookback_days: 90,
    steps: [{ action: 'warn' }, { action: 'restrict', duration_hours: 24 }, { action: 'ban' }],
  });

  test('the step after the earlier sanctions; past the last, the last again; none without steps', () => {
    expect(suggestStep(ladder, 'harass', 0)?.step).toEqual({ action: 'warn' });
    expect(suggestStep(ladder, 'harass', 1)?.step).toEqual({
      action: 'restrict',
      duration_hours: 24,
    });
    expect(suggestStep(ladder, 'harass', 7)?.step).toEqual({ action: 'ban' });
    expect(suggestStep(ladder, 'harass', 0)).toMatchObject({ prior: 0, ladderVersion: 3 });
    expect(suggestStep(ladderOf({ lookback_days: null, steps: [] }), 'harass', 0)).toBeNull();
  });

  test('off the ladder: another action or duration; the same of both is on it', () => {
    const restrict = suggestStep(ladder, 'harass', 1)!;
    expect(offLadder(restrict, { action: 'restrict', durationHours: 24 })).toBe(false);
    expect(offLadder(restrict, { action: 'restrict', durationHours: 48 })).toBe(true);
    expect(offLadder(restrict, { action: 'restrict' })).toBe(true);
    expect(offLadder(restrict, { action: 'suspend', durationHours: 24 })).toBe(true);
    expect(offLadder(suggestStep(ladder, 'harass', 0)!, { action: 'warn' })).toBe(false);
  });
});
