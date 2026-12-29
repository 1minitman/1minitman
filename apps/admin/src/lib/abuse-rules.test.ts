import { RULE_PATTERN_REFUSALS } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import {
  createBody,
  draftFromRule,
  draftProblems,
  emptyDraft,
  isPatternPath,
  isPending,
  patchBody,
  patternProblem,
  ruleEtag,
  ruleQuery,
  ruleSearch,
  serverPatternProblem,
  testBody,
  type AbuseRule,
  type RuleDraft,
} from './abuse-rules';

const RULE: AbuseRule = {
  id: '0193f1a2-0000-7000-8000-0000000000a1',
  key: 'payments.cash_app',
  name: 'Payment apps',
  kind: 'regex',
  pattern: 'cash ?app',
  applies_to: ['message', 'bio'],
  action: 'warn_receiver',
  threshold: {},
  locales: ['en'],
  is_active: true,
  version: 3,
  hits_7d: 12,
  pending_approval_id: null,
  updated_by: null,
  updated_at: '2026-12-20T10:00:00.000Z',
};

const draft = (over: Partial<RuleDraft> = {}): RuleDraft => ({ ...draftFromRule(RULE), ...over });

/**
 * Rule 29's refusals, one sample each, with where the refused construct starts. The API's own
 * test (`safety-rules.test.ts`) holds the same list against the server's check: the console and
 * the server must refuse the same patterns for the same reason at the same place, so a drift on
 * either side fails one of the two (coordinator, 22 Dec 2026). Built from parts: test data that
 * is never compiled, which a literal would read to static analysis as a regex in use.
 */
const REFUSED_PATTERNS = [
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
] as const;

describe('A17 abuse rules (P-0792)', () => {
  it('the URL keeps only what the API accepts; the default sort is left out', () => {
    expect(
      ruleSearch({
        kind: 'regex',
        action: 'nope',
        surface: 'bio',
        locale: 'fr',
        active: 'false',
        sort: 'key:asc',
      }),
    ).toEqual({ kind: 'regex', surface: 'bio', locale: 'fr', active: false });
    expect(ruleSearch({ sort: 'hits_7d:desc', active: 'true' })).toEqual({
      sort: 'hits_7d:desc',
      active: true,
    });
    expect(ruleQuery({ active: false, kind: 'keyword' }, 'c1')).toEqual({
      active: 'false',
      kind: 'keyword',
      cursor: 'c1',
    });
  });

  it('If-Match is the rule’s version, quoted', () => {
    expect(ruleEtag(RULE)).toBe('"3"');
  });

  it('rule 29: the console refuses each pattern as the server does, at the same place', () => {
    // Every refusal the shared check knows has a sample here.
    expect(new Set(REFUSED_PATTERNS.map(([, reason]) => reason))).toEqual(
      new Set(RULE_PATTERN_REFUSALS),
    );
    for (const [pattern, reason, position] of REFUSED_PATTERNS) {
      expect({ pattern, problem: patternProblem('regex', pattern) }).toEqual({
        pattern,
        problem: { field: 'pattern', kind: 'refused', reason, position },
      });
    }
    expect(patternProblem('regex', 'cash ?app')).toBeNull();
    expect(patternProblem('regex', '\\bwhats ?app\\b')).toBeNull();
  });

  it('a keyword needs a term; velocity and classifier rules have no pattern', () => {
    expect(patternProblem('keyword', ' | ')).toEqual({ field: 'pattern', kind: 'keyword_terms' });
    expect(patternProblem('keyword', 'cashapp|venmo')).toBeNull();
    expect(patternProblem('keyword', '')).toEqual({ field: 'pattern', kind: 'required' });
    // A keyword is not a regex: a backreference-looking term is just text.
    expect(patternProblem('keyword', ['(a)', '\\1'].join(''))).toBeNull();
    expect(patternProblem('velocity', '')).toBeNull();
    expect(patternProblem('classifier', 'ignored')).toBeNull();
  });

  it('what the form still needs: key, name, surfaces, rule 30, thresholds, locales', () => {
    expect(draftProblems(draft(), false)).toEqual([]);
    const fresh = { ...emptyDraft(), name: 'x', pattern: 'spam', applies_to: ['bio' as const] };
    expect(draftProblems(fresh, true)).toEqual([{ field: 'key', kind: 'required' }]);
    expect(draftProblems({ ...fresh, key: 'Bad Key' }, true)).toEqual([
      { field: 'key', kind: 'key_format' },
    ]);
    // The key is never checked on a change: it cannot change.
    expect(draftProblems({ ...draft(), key: '' }, false)).toEqual([]);
    expect(
      draftProblems(
        draft({ name: ' ', applies_to: [], locales: ['en', 'fr', 'pcm', 'en'] }),
        false,
      ),
    ).toEqual([
      { field: 'name', kind: 'required' },
      { field: 'applies_to', kind: 'surfaces' },
      { field: 'locales', kind: 'locales' },
    ]);
    expect(draftProblems(draft({ action: 'auto_restrict' }), false)).toEqual([
      { field: 'action', kind: 'auto_restrict' },
    ]);
    const velocity = draft({ kind: 'velocity', action: 'auto_restrict', pattern: '' });
    expect(draftProblems({ ...velocity, window_seconds: '0', count: '2.5' }, false)).toEqual([
      { field: 'window_seconds', kind: 'whole_positive' },
      { field: 'count', kind: 'whole_positive' },
    ]);
    expect(draftProblems({ ...velocity, window_seconds: '60', count: '5' }, false)).toEqual([]);
    const classifier = draft({ kind: 'classifier', action: 'auto_restrict', pattern: '' });
    expect(draftProblems({ ...classifier, min_score: '1.2' }, false)).toEqual([
      { field: 'min_score', kind: 'score' },
    ]);
    expect(draftProblems({ ...classifier, min_score: '0.85' }, false)).toEqual([]);
  });

  it('the bodies: a pattern only for text kinds, a threshold only where one applies, the contract’s order', () => {
    expect(
      createBody(
        { ...draft(), key: 'payments.cash_app', applies_to: ['bio', 'message'] },
        ' why  ',
      ),
    ).toEqual({
      key: 'payments.cash_app',
      name: 'Payment apps',
      kind: 'regex',
      pattern: 'cash ?app',
      applies_to: ['bio', 'message'],
      action: 'warn_receiver',
      locales: ['en'],
      is_active: true,
      reason: 'why',
    });
    const velocity = patchBody(
      draft({
        kind: 'velocity',
        pattern: 'left over',
        action: 'auto_restrict',
        window_seconds: '60',
        count: '5',
        applies_to: ['message', 'nickname'],
        is_active: false,
      }),
      'Too many',
    );
    expect(velocity).toEqual({
      name: 'Payment apps',
      kind: 'velocity',
      applies_to: ['nickname', 'message'],
      action: 'auto_restrict',
      threshold: { window_seconds: 60, count: 5 },
      locales: ['en'],
      is_active: false,
      reason: 'Too many',
    });
    expect(velocity).not.toHaveProperty('key');
    expect(
      patchBody(draft({ kind: 'classifier', action: 'flag', min_score: '0.9' }), 'Score'),
    ).toMatchObject({ threshold: { min_score: 0.9 } });
  });

  it('a dry run sends the sample and the unsaved form as the draft', () => {
    expect(testBody(draft({ pattern: 'venmo' }), 'pay me on venmo', 'message', '')).toEqual({
      sample: 'pay me on venmo',
      surface: 'message',
      draft: {
        kind: 'regex',
        pattern: 'venmo',
        action: 'warn_receiver',
        applies_to: ['bio', 'message'],
        locales: ['en'],
      },
    });
    expect(testBody(draft(), 'x', 'bio', 'fr')).toMatchObject({ locale: 'fr' });
  });

  it('a change waiting for approval blocks another', () => {
    expect(isPending(RULE)).toBe(false);
    expect(isPending({ pending_approval_id: '0193f1a2-0000-7000-8000-0000000000ff' })).toBe(true);
  });

  // P-1206 (TRX-980; GAP-MOD09-91, GAP-MOD09-99): the server's refusal of a pattern, read as the
  // console's own check when it carries a known reason and a position.
  it("reads the server's pattern refusal as its own, on a save or a dry run", () => {
    expect(isPatternPath('pattern')).toBe(true);
    expect(isPatternPath('draft.pattern')).toBe(true);
    expect(isPatternPath('name')).toBe(false);
    for (const reason of RULE_PATTERN_REFUSALS) {
      expect(serverPatternProblem({ path: 'pattern', reason, position: 3 })).toEqual({
        field: 'pattern',
        kind: 'refused',
        reason,
        position: 3,
      });
    }
    expect(
      serverPatternProblem({ path: 'draft.pattern', reason: 'lookaround', position: 0 }),
    ).toEqual({ field: 'pattern', kind: 'refused', reason: 'lookaround', position: 0 });
    // Without both, or with a reason the console does not know, the field code's words show.
    expect(serverPatternProblem({ path: 'pattern' })).toBeNull();
    expect(serverPatternProblem({ path: 'pattern', reason: 'lookaround' })).toBeNull();
    expect(serverPatternProblem({ path: 'pattern', position: 2 })).toBeNull();
    expect(
      serverPatternProblem({ path: 'pattern', reason: 'a_new_reason', position: 2 }),
    ).toBeNull();
    expect(serverPatternProblem({ path: 'name', reason: 'lookaround', position: 2 })).toBeNull();
  });
});
