import { describe, expect, test } from 'bun:test';
import type { RulePatternRefusal } from '@1minitman/contracts';
import { createLogger } from '../../platform/logger';
import { type ProblemError } from '../../platform/errors';
import {
  createSafetyRules,
  outcomeOf,
  patternProblem,
  type RuleStore,
  type RuleView,
} from './index';

// A17 abuse rules without a database (MOD-09-API-09, P-0498; rules 28–31; TRX-287).

const RULE: RuleView = {
  id: '00000000-0000-7000-8000-000000000001',
  key: 'test.rule',
  name: 'Test',
  kind: 'keyword',
  pattern: 'scam',
  applies_to: ['bio'],
  action: 'flag',
  threshold: {},
  locales: [],
  is_active: false,
  version: 4,
  hits_7d: 0,
  pending_approval_id: null,
  updated_by: null,
  updated_at: '2026-12-14T00:00:00.000Z',
};

const store = (rule: RuleView = RULE): RuleStore => ({
  list: () => Promise.resolve({ items: [] } as never),
  one: () => Promise.resolve(rule),
  hits: () => Promise.resolve({ items: [] } as never),
  recordTest: () => Promise.resolve(),
});
const logger = createLogger('error');
// A nested quantifier the complexity check must refuse (rule 29). Built from parts: it is test
// data that is never compiled, and a literal would read to static analysis as a regex in use.
const NESTED_QUANTIFIER = ['(a', '+)', '+$'].join('');

describe('rule 29: patterns', () => {
  test('a regex passes the complexity check; a keyword needs a term; other kinds have none', () => {
    expect(patternProblem({ kind: 'regex', pattern: 'abc\\d{2}' })).toBeNull();
    expect(patternProblem({ kind: 'regex', pattern: NESTED_QUANTIFIER })).toMatchObject({
      path: 'pattern',
      code: 'invalid_format',
    });
    expect(patternProblem({ kind: 'keyword', pattern: 'a|b' })).toBeNull();
    expect(patternProblem({ kind: 'keyword', pattern: ' | ' })).toMatchObject({
      code: 'invalid_format',
    });
    expect(patternProblem({ kind: 'keyword' })).toEqual({
      path: 'pattern',
      code: 'required',
      message: 'Required',
    });
    // P-1206: only a refused regex carries a reason and a position.
    expect(patternProblem({ kind: 'keyword', pattern: ' | ' })).not.toHaveProperty('position');
    expect(patternProblem({ kind: 'keyword', pattern: ' | ' })).not.toHaveProperty('reason');
    expect(patternProblem({ kind: 'velocity' })).toBeNull();
    expect(patternProblem({ kind: 'velocity', pattern: 'x' })).toMatchObject({
      code: 'not_allowed',
    });
  });

  // P-0792 (coordinator, 22 Dec 2026): the A17 console runs the shared check before sending and
  // shows its reason and position; the server must refuse the same patterns for the same reason at
  // the same place. The console's test (`apps/admin/src/lib/abuse-rules.test.ts`) holds this same
  // list, so a drift on either side fails one of the two. Built from parts, as above.
  test('P-0792: each refusal, its reason and position, as the console shows them', () => {
    const refused: readonly [string, RulePatternRefusal, number][] = [
      [['(a)', '\\1'].join(''), 'backreference', 3],
      [['a(?', '=b)'].join(''), 'lookaround', 1],
      [['(a', '+)+'].join(''), 'nested_quantifier', 0],
      [['(a|a', 'a)*'].join(''), 'quantified_alternation', 0],
      [['a*', 'b*'].join(''), 'unbounded_repeat', 2],
      [['a*', 'b?'].join(''), 'repeat_beside_unbounded', 2],
      [['a*', 'bcdefg'].join(''), 'too_long_after_unbounded', 6],
      [['a{1,', '30}'].join(''), 'repeat_too_large', 0],
      [['a{1,9}b{1,9}', 'c{1,9}d{1,9}'].join(''), 'too_many_paths', 12],
      ['(', 'does_not_compile', 0],
      ['x'.repeat(600), 'too_long', 512],
    ];
    for (const [pattern, reason, position] of refused) {
      expect({ reason, problem: patternProblem({ kind: 'regex', pattern }) }).toEqual({
        reason,
        problem: {
          path: 'pattern',
          code: 'invalid_format',
          message: `Refused (${reason}) at position ${position}`,
          // P-1206 (TRX-980): the same reason and position, machine-readable.
          reason,
          position,
        },
      });
    }
  });

  test('the strongest outcome wins; nothing matched is no_match', () => {
    expect(outcomeOf([{ action: 'flag' }, { action: 'block_inline' }])).toBe('block_inline');
    expect(outcomeOf([{ action: 'flag' }, { action: 'warn_receiver' }])).toBe('warn_receiver');
    expect(outcomeOf([{ action: 'flag' }])).toBe('flag');
    // Block beats a warning, whichever comes first.
    expect(outcomeOf([{ action: 'warn_receiver' }, { action: 'block_inline' }])).toBe(
      'block_inline',
    );
    expect(outcomeOf([{ action: 'block_inline' }, { action: 'warn_receiver' }])).toBe(
      'block_inline',
    );
    expect(outcomeOf([])).toBe('no_match');
  });
});

describe('the service', () => {
  test('rule 28: create asks abuse_rule.create; is_active false asks disable, else update', async () => {
    const asked: { action: string; targetId: string | null }[] = [];
    const ask = (input: { action: string; targetId: string | null }) => {
      asked.push({ action: input.action, targetId: input.targetId });
      return Promise.resolve({ approval_id: 'a' });
    };
    const rules = createSafetyRules({
      store: store(),
      source: { activeRules: () => Promise.resolve([]) },
      logger,
    });
    const fields = {
      name: 'x',
      kind: 'keyword' as const,
      pattern: 'scam',
      applies_to: ['bio' as const],
      action: 'flag' as const,
      locales: [],
      is_active: true,
      reason: 'a good reason',
    };
    await rules.create({ key: 'test.new', ...fields }, ask);
    await rules.update(RULE.id, fields, ask);
    await rules.update(RULE.id, { ...fields, is_active: false }, ask);
    expect(asked).toEqual([
      { action: 'abuse_rule.create', targetId: null },
      { action: 'abuse_rule.update', targetId: RULE.id },
      { action: 'abuse_rule.disable', targetId: RULE.id },
    ]);
    // A refused pattern never becomes a request.
    const refused = await rules
      .create({ key: 'test.bad', ...fields, kind: 'regex', pattern: NESTED_QUANTIFIER }, ask)
      .catch((error: unknown) => error);
    expect((refused as ProblemError).code).toBe('validation');
    expect(asked).toHaveLength(3);
    expect(await rules.version(RULE.id)).toBe(4);
  });

  test('the test: the stored rule alone, and the live set with the draft in its place', async () => {
    const live = [
      {
        id: 'other',
        key: 'a.other',
        kind: 'keyword' as const,
        pattern: 'money',
        action: 'flag' as const,
      },
    ];
    const rules = createSafetyRules({
      store: store(),
      source: { activeRules: () => Promise.resolve(live) },
      logger,
    });
    const stored = await rules.test(RULE.id, {
      sample: 'send money, scam',
      surface: 'bio',
    } as never);
    // The stored rule is inactive: it matches alone, the live set runs only the other rule.
    expect(stored).toEqual({
      rule: 'flag',
      rule_set: 'flag',
      matched_rule_keys: ['a.other'],
      counts: { sample_length: 16, matched_rules: 1 },
    });
    const drafted = await rules.test(RULE.id, {
      sample: 'scam',
      surface: 'bio',
      draft: {
        kind: 'keyword',
        pattern: 'scam',
        action: 'block_inline',
        applies_to: ['bio'],
        locales: [],
      },
    } as never);
    expect(drafted).toMatchObject({
      rule: 'block_inline',
      rule_set: 'block_inline',
      matched_rule_keys: ['test.rule'],
    });
    // A draft for another surface is not in the live set.
    const elsewhere = await rules.test(RULE.id, {
      sample: 'scam',
      surface: 'bio',
      draft: {
        kind: 'keyword',
        pattern: 'scam',
        action: 'block_inline',
        applies_to: ['nickname'],
        locales: [],
      },
    } as never);
    expect(elsewhere).toMatchObject({ rule: 'block_inline', rule_set: 'no_match' });
    // A draft for other locales is not in the live set of this one; for this one it is.
    const draftFor = (locales: string[]) =>
      rules.test(RULE.id, {
        sample: 'scam',
        surface: 'bio',
        locale: 'en',
        draft: { kind: 'keyword', pattern: 'scam', action: 'flag', applies_to: ['bio'], locales },
      } as never);
    expect(await draftFor(['fr'])).toMatchObject({ rule: 'flag', rule_set: 'no_match' });
    expect(await draftFor(['en'])).toMatchObject({ rule: 'flag', rule_set: 'flag' });
  });

  test('the test: the stored rule never runs beside its draft', async () => {
    // The stored rule is live and matches the sample; its draft does not.
    const live = [
      {
        id: RULE.id,
        key: RULE.key,
        kind: 'keyword' as const,
        pattern: 'scam',
        action: 'block_inline' as const,
      },
    ];
    const rules = createSafetyRules({
      store: store({ ...RULE, is_active: true, action: 'block_inline' }),
      source: { activeRules: () => Promise.resolve(live) },
      logger,
    });
    expect(await rules.test(RULE.id, { sample: 'scam', surface: 'bio' } as never)).toMatchObject({
      rule_set: 'block_inline',
      matched_rule_keys: [RULE.key],
    });
    const drafted = await rules.test(RULE.id, {
      sample: 'scam',
      surface: 'bio',
      draft: {
        kind: 'keyword',
        pattern: 'fraud',
        action: 'block_inline',
        applies_to: ['bio'],
        locales: [],
      },
    } as never);
    expect(drafted).toMatchObject({
      rule: 'no_match',
      rule_set: 'no_match',
      matched_rule_keys: [],
    });
  });

  // GAP-MOD09-90 (P-1205, TRX-979): a rule not yet saved, tried on a sample.
  const draftOf = (extra: Record<string, unknown> = {}) => ({
    kind: 'keyword' as const,
    pattern: 'scam',
    action: 'block_inline' as const,
    applies_to: ['bio' as const],
    locales: [],
    ...extra,
  });

  test('P-1205: a new rule alone and beside the live set; only live rules are named', async () => {
    const live = [
      {
        id: 'other',
        key: 'a.other',
        kind: 'keyword' as const,
        pattern: 'money',
        action: 'flag' as const,
      },
    ];
    const rules = createSafetyRules({
      store: store(),
      source: { activeRules: () => Promise.resolve(live) },
      logger,
    });
    expect(
      await rules.testDraft({
        sample: 'send money, scam',
        surface: 'bio',
        draft: draftOf(),
      } as never),
    ).toEqual({
      rule: 'block_inline',
      rule_set: 'block_inline',
      // The draft has no key yet: the live rules that matched, never the draft's stand-in.
      matched_rule_keys: ['a.other'],
      counts: { sample_length: 16, matched_rules: 2 },
    });
    // Elsewhere (another surface or locale) the draft does not join the live set.
    expect(
      await rules.testDraft({
        sample: 'scam',
        surface: 'bio',
        draft: draftOf({ applies_to: ['nickname'] }),
      } as never),
    ).toMatchObject({ rule: 'block_inline', rule_set: 'no_match', matched_rule_keys: [] });
    expect(
      await rules.testDraft({
        sample: 'scam',
        surface: 'bio',
        locale: 'en',
        draft: draftOf({ locales: ['fr'] }),
      } as never),
    ).toMatchObject({ rule: 'block_inline', rule_set: 'no_match' });
  });

  test('P-1205: past the regex cap the new rule waits; it never pushes a live rule out', async () => {
    const live = [
      {
        id: 'r1',
        key: 'a.live',
        kind: 'regex' as const,
        pattern: 'money',
        action: 'flag' as const,
        regexCap: 1,
      },
    ];
    const rules = createSafetyRules({
      store: store(),
      source: { activeRules: () => Promise.resolve(live) },
      logger,
    });
    expect(
      await rules.testDraft({
        sample: 'money scam',
        surface: 'bio',
        draft: draftOf({ kind: 'regex', pattern: 'sc.m' }),
      } as never),
    ).toEqual({
      // Alone it runs; in the live set the cap is spent by the live rule.
      rule: 'block_inline',
      rule_set: 'flag',
      matched_rule_keys: ['a.live'],
      counts: { sample_length: 10, matched_rules: 1 },
    });
  });

  test('P-1205: a catastrophic draft pattern is refused before anything runs', async () => {
    // The coordinator's condition (28 Dec 2026): the same refusal as a saved rule, before any
    // evaluation. The live set is never read, so the evaluator never starts.
    let reads = 0;
    const rules = createSafetyRules({
      store: store(),
      source: {
        activeRules: () => {
          reads += 1;
          return Promise.resolve([]);
        },
      },
      logger,
    });
    const refused = await rules
      .testDraft({
        sample: 'a'.repeat(2000),
        surface: 'bio',
        draft: draftOf({ kind: 'regex', pattern: NESTED_QUANTIFIER }),
      } as never)
      .catch((error: unknown) => error);
    expect((refused as ProblemError).code).toBe('validation');
    expect((refused as ProblemError).details).toMatchObject({
      errors: [
        {
          path: 'draft.pattern',
          message: 'Refused (nested_quantifier) at position 0',
          // P-1206 (TRX-980): the new rule's dry run carries the reason and position too.
          reason: 'nested_quantifier',
          position: 0,
        },
      ],
    });
    expect(reads).toBe(0);
    // Over the length cap is refused the same way.
    const long = await rules
      .testDraft({
        sample: 'x',
        surface: 'bio',
        draft: draftOf({ kind: 'regex', pattern: 'x'.repeat(600) }),
      } as never)
      .catch((error: unknown) => error);
    expect((long as ProblemError).details).toMatchObject({
      errors: [
        {
          path: 'draft.pattern',
          message: 'Refused (too_long) at position 512',
          reason: 'too_long',
          position: 512,
        },
      ],
    });
    expect(reads).toBe(0);
  });
});
