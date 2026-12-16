import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  SANCTION_CATEGORIES,
  type SanctionsLadder,
  SanctionsLadderSchema,
  SanctionsLadderWriteSchema,
  sanctionsLadderProblems,
} from './sanctions-ladder';

// The sanctions ladder (MOD-09 plan rule 27, §4.4; P-0481). The seed reads; a write needs every
// category set, `minor` one ban, nothing after a ban, durations and scopes where they belong.

const seed = (() => {
  const sql = readFileSync(
    new URL('../../../db/migrations/0001_baseline_v3_4.sql', import.meta.url),
    'utf8',
  );
  const line = sql.split('\n').find((l) => l.startsWith(" ('safety.sanctions_ladder','"))!;
  const json = line.slice(" ('safety.sanctions_ladder','".length, line.indexOf("','json'"));
  const { version, categories } = JSON.parse(json) as SanctionsLadder;
  return { version, categories };
})();

const filled = (): SanctionsLadder => ({
  version: 2,
  categories: Object.fromEntries(
    SANCTION_CATEGORIES.map((c) => [
      c,
      c === 'minor'
        ? { lookback_days: null, steps: [{ action: 'ban' }] }
        : {
            lookback_days: 180,
            steps: [
              { action: 'warn' },
              { action: 'restrict', duration_hours: 168, scope: ['direct_specs'] },
              { action: 'suspend', duration_hours: 720 },
              { action: 'ban' },
            ],
          },
    ]),
  ) as SanctionsLadder['categories'],
});

describe('the sanctions ladder', () => {
  test('the seeded ladder reads, with the seed’s categories in order, and cannot be saved as is', () => {
    const parsed = SanctionsLadderSchema.parse(seed);
    expect(Object.keys(parsed.categories)).toEqual([...SANCTION_CATEGORIES]);
    const problems = sanctionsLadderProblems(parsed);
    expect(problems.every((p) => p.code === 'no_steps')).toBe(true);
    expect(problems.map((p) => p.category)).not.toContain('minor');
    expect(SanctionsLadderWriteSchema.safeParse(seed).success).toBe(false);
  });

  test('a full ladder saves', () => {
    expect(sanctionsLadderProblems(filled())).toEqual([]);
    expect(SanctionsLadderWriteSchema.safeParse(filled()).success).toBe(true);
  });

  test('minor ends in one ban', () => {
    const ladder = filled();
    ladder.categories.minor.steps = [{ action: 'warn' }, { action: 'ban' }];
    expect(sanctionsLadderProblems(ladder)).toEqual([{ category: 'minor', code: 'minor_not_ban' }]);
  });

  test('nothing after a ban; durations on restrict and suspend; scope on restrict', () => {
    const ladder = filled();
    ladder.categories.money.steps = [
      { action: 'warn', duration_hours: 1 },
      { action: 'suspend', scope: ['discovery'] },
      { action: 'ban' },
      { action: 'warn' },
    ];
    expect(sanctionsLadderProblems(ladder)).toEqual([
      { category: 'money', step: 0, code: 'duration_not_allowed' },
      { category: 'money', step: 1, code: 'scope_not_allowed' },
      { category: 'money', step: 3, code: 'step_after_ban' },
    ]);
    const result = SanctionsLadderWriteSchema.safeParse(ladder);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual([
      'categories.money.steps.0',
      'categories.money.steps.1',
      'categories.money.steps.3',
    ]);
  });

  test('a write issue for an empty category points at its steps', () => {
    const ladder = filled();
    ladder.categories.fake.steps = [];
    const result = SanctionsLadderWriteSchema.safeParse(ladder);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual(['categories.fake.steps']);
  });

  test('shape: only the four actions, positive bounded durations, every category present', () => {
    const ladder = filled() as unknown as {
      categories: Record<string, { steps: Record<string, unknown>[] }>;
    };
    ladder.categories.money!.steps[0] = { action: 'refund' };
    expect(SanctionsLadderSchema.safeParse(ladder).success).toBe(false);
    const zero = filled();
    zero.categories.money.steps[1] = { action: 'restrict', duration_hours: 0 };
    expect(SanctionsLadderSchema.safeParse(zero).success).toBe(false);
    const { other: _other, ...rest } = filled().categories;
    expect(SanctionsLadderSchema.safeParse({ version: 2, categories: rest }).success).toBe(false);
  });
});
