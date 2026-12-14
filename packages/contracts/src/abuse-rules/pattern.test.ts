import { describe, expect, test } from 'bun:test';
import { checkRulePattern, RULE_PATTERN_MAX_LENGTH } from './pattern';

// MOD-09 rule 29 (P-0482): the static complexity check of `regex` abuse rules.

/** The seeded `regex` rules as 0098 leaves them (contact_details bounded, money.early_chat). */
const SEEDED = [
  '(\\+?\\d[\\d\\s-]{4,20}\\d|@[a-z0-9_.]{3}|https?://|www\\.|\\.(com|ng|net|org)(\\W|$)|whatsapp|telegram|instagram|snapchat|wa\\.me|t\\.me)',
  '(send (me )?money|bank|account number|gift ?card|crypto|usdt|airtime)',
];
/** The baseline's contact_details pattern: two unbounded repeats, refused (0098 bounds them). */
const BASELINE_CONTACT =
  '(\\+?\\d[\\d\\s-]{4,}\\d|@[a-z0-9_.]{3,}|https?://|www\\.|\\.(com|ng|net|org)(\\W|$)|whatsapp|telegram|instagram|snapchat|wa\\.me|t\\.me)';

describe('MOD-09 rule 29: regex rules pass a complexity check before they run', () => {
  test('rule 29: the seeded regex rules pass', () => {
    for (const pattern of SEEDED) expect(checkRulePattern(pattern)).toEqual({ ok: true });
    expect(checkRulePattern(BASELINE_CONTACT)).toMatchObject({
      ok: false,
      reason: 'repeat_beside_unbounded',
    });
  });

  test('rule 29: a second unbounded repeat is refused where it starts', () => {
    // The reviewer's patterns (#472): polynomial, seconds to days at 4,000 characters.
    expect(checkRulePattern('a*a*a*a*b')).toEqual({
      ok: false,
      reason: 'unbounded_repeat',
      position: 2,
    });
    expect(checkRulePattern('\\d*\\d*\\d*\\d*x')).toMatchObject({
      reason: 'unbounded_repeat',
      position: 3,
    });
    expect(checkRulePattern('.*.*.*.*=')).toMatchObject({ reason: 'unbounded_repeat' });
    expect(checkRulePattern('\\w+\\s*\\w+\\s*\\w+\\s*\\w+!')).toMatchObject({
      reason: 'unbounded_repeat',
      position: 3,
    });
    expect(checkRulePattern('a{2,}b+')).toMatchObject({ reason: 'unbounded_repeat', position: 5 });
    expect(checkRulePattern('(?:a*)(?:b*)')).toMatchObject({
      reason: 'unbounded_repeat',
      position: 9,
    });
  });

  test('rule 29: one unbounded repeat in the whole pattern, top-level alternatives included', () => {
    // The reviewer's third finding (#472 d7df337b): 26 alternatives of `\\d*\\d\\d\\dX` took 536 ms.
    const branches = Array.from(
      { length: 26 },
      (_, i) => `\\d*\\d\\d\\d${String.fromCharCode(65 + i)}`,
    );
    expect(checkRulePattern(branches.join('|'))).toEqual({
      ok: false,
      reason: 'unbounded_repeat',
      position: 11,
    });
    // Two side by side, each fine alone: refused at the second repeat's atom.
    expect(checkRulePattern('\\d*x|\\w*y')).toEqual({
      ok: false,
      reason: 'unbounded_repeat',
      position: 5,
    });
    expect(checkRulePattern('a|b*|c+')).toMatchObject({ reason: 'unbounded_repeat', position: 5 });
  });

  test('rule 29: nothing with more than one path sits beside the unbounded repeat', () => {
    expect(checkRulePattern('\\d?\\d*x')).toEqual({
      ok: false,
      reason: 'repeat_beside_unbounded',
      position: 3,
    });
    expect(checkRulePattern('\\d*\\d{0,20}x')).toMatchObject({ reason: 'repeat_beside_unbounded' });
    expect(checkRulePattern('\\d*(?:\\d|\\d)x')).toMatchObject({
      reason: 'repeat_beside_unbounded',
    });
    expect(checkRulePattern('(\\d*|y)z')).toMatchObject({ reason: 'repeat_beside_unbounded' });
    // Exact counts and separate top-level branches are fine.
    for (const pattern of [
      '\\d*x',
      'ab{3}c*d',
      '\\d*x|foo|ba?r',
      'foo|\\d*x|bar',
      '(?:\\d*)x',
      '\\w+@',
    ]) {
      expect(checkRulePattern(pattern)).toEqual({ ok: true });
    }
  });

  test('rule 29: at most four atoms follow the unbounded repeat', () => {
    // The reviewer's patterns on 27255847 (#472): 295 ms and 822 ms at 4,000 characters.
    expect(checkRulePattern('\\d*' + '\\d'.repeat(200) + 'x')).toEqual({
      ok: false,
      reason: 'too_long_after_unbounded',
      position: 11,
    });
    expect(checkRulePattern('.*' + '.'.repeat(400) + '=')).toEqual({
      ok: false,
      reason: 'too_long_after_unbounded',
      position: 6,
    });
    // At the cap; atoms before the repeat are free; `{n}` counts n; groups carry their tail.
    for (const pattern of [
      '\\d*\\d\\d\\dx',
      '.*...',
      '\\d\\d\\d\\d\\d\\d*x',
      '\\d*\\d{4}',
      '(?:\\d*\\d)\\d\\d\\d',
    ]) {
      expect(checkRulePattern(pattern)).toEqual({ ok: true });
    }
    // Anchors match no character and do not count: the sign-up rule `@temp[a-z]*\.org$`.
    for (const pattern of ['@temp[a-z]*\\.org$', '^\\w+\\b\\.com\\b$']) {
      expect(checkRulePattern(pattern)).toEqual({ ok: true });
    }
    expect(checkRulePattern('\\d*\\d{5}')).toMatchObject({
      reason: 'too_long_after_unbounded',
      position: 3,
    });
    expect(checkRulePattern('(?:\\d*\\d\\d)\\d\\dx')).toEqual({
      ok: false,
      reason: 'too_long_after_unbounded',
      position: 15,
    });
  });

  test('rule 29: bounded repeats stay small', () => {
    expect(checkRulePattern('a{0,20}')).toEqual({ ok: true });
    expect(checkRulePattern('ab{0,21}')).toEqual({
      ok: false,
      reason: 'repeat_too_large',
      position: 1,
    });
    expect(checkRulePattern('a{25}')).toMatchObject({ reason: 'repeat_too_large' });
    // 8 x 8 x 8 = 512 paths pass; one more alternative is too many.
    expect(checkRulePattern('a{0,7}b{0,7}c{0,7}')).toEqual({ ok: true });
    // Refused where the sequence goes over, at the `d`.
    expect(checkRulePattern('a{0,7}b{0,7}c{0,7}d?')).toEqual({
      ok: false,
      reason: 'too_many_paths',
      position: 18,
    });
    // Top-level alternatives of 441 paths each: refused for the whole pattern, at its start.
    expect(checkRulePattern('xa{0,20}b{0,20}|c{0,20}d{0,20}')).toEqual({
      ok: false,
      reason: 'too_many_paths',
      position: 0,
    });
    expect(checkRulePattern('(?:a|b|c|d){0,1}x{0,20}y{0,20}')).toMatchObject({
      reason: 'quantified_alternation',
    });
    expect(checkRulePattern('(?:a|b|c)x{0,20}y{0,20}')).toMatchObject({ reason: 'too_many_paths' });
    // Alternatives add: two branches of 441 paths are 882.
    expect(checkRulePattern('(?:a{0,20}b{0,20}|c{0,20}d{0,20})')).toEqual({
      ok: false,
      reason: 'too_many_paths',
      position: 0,
    });
  });

  test('rule 29: plain patterns pass', () => {
    for (const pattern of [
      'abc',
      'a+bc',
      'a{2,5}b{3}c{0,20}',
      'a{2}b{3}c{1,}',
      '(?:ab)+',
      '(ab)?',
      '[a-z(|)+*]+',
      '[\\]]+',
      'x\\(y\\)+',
      '(?<name>ab)c',
      '\\0',
      'a+?',
    ]) {
      expect(checkRulePattern(pattern)).toEqual({ ok: true });
    }
  });

  test('rule 29: nested quantifiers are refused where the group starts', () => {
    expect(checkRulePattern('x(a+)+')).toEqual({
      ok: false,
      reason: 'nested_quantifier',
      position: 1,
    });
    expect(checkRulePattern('((a)*b)*')).toMatchObject({
      reason: 'nested_quantifier',
      position: 0,
    });
    expect(checkRulePattern('(a{2,})*')).toMatchObject({ reason: 'nested_quantifier' });
    expect(checkRulePattern('(?:a[b]+){3}')).toMatchObject({ reason: 'nested_quantifier' });
  });

  test('rule 29: a quantified group holding an alternation is refused', () => {
    expect(checkRulePattern('ab(a|aa)*')).toEqual({
      ok: false,
      reason: 'quantified_alternation',
      position: 2,
    });
    expect(checkRulePattern('(a|b)?')).toMatchObject({ reason: 'quantified_alternation' });
  });

  test('rule 29: back-references and lookarounds are refused', () => {
    expect(checkRulePattern('(a)\\1')).toEqual({ ok: false, reason: 'backreference', position: 3 });
    expect(checkRulePattern('(?<n>a)\\k<n>')).toMatchObject({ reason: 'backreference' });
    expect(checkRulePattern('a(?=b)')).toEqual({ ok: false, reason: 'lookaround', position: 1 });
    expect(checkRulePattern('a(?!b)')).toMatchObject({ reason: 'lookaround' });
    expect(checkRulePattern('(?<=a)b')).toMatchObject({ reason: 'lookaround' });
    expect(checkRulePattern('(?<!a)b')).toMatchObject({ reason: 'lookaround' });
  });

  test('rule 29: long and broken patterns are refused', () => {
    expect(checkRulePattern('a'.repeat(RULE_PATTERN_MAX_LENGTH))).toEqual({ ok: true });
    expect(checkRulePattern('a'.repeat(RULE_PATTERN_MAX_LENGTH + 1))).toMatchObject({
      reason: 'too_long',
    });
    expect(checkRulePattern('(ab')).toEqual({ ok: false, reason: 'does_not_compile', position: 0 });
    expect(checkRulePattern('ab)')).toEqual({ ok: false, reason: 'does_not_compile', position: 2 });
    expect(checkRulePattern('a{')).toMatchObject({ reason: 'does_not_compile' });
    expect(checkRulePattern('[a-')).toMatchObject({ reason: 'does_not_compile' });
    // JavaScript reads `[]` as an empty class, so the `]` after it stands alone and is refused.
    expect(checkRulePattern('[]a]+')).toMatchObject({ reason: 'does_not_compile' });
  });

  test('rule 29: the check is linear on long hostile patterns', () => {
    const hostile = '('.repeat(200) + 'a' + ')'.repeat(200) + '+'.repeat(100);
    const started = performance.now();
    checkRulePattern(hostile.slice(0, RULE_PATTERN_MAX_LENGTH));
    expect(performance.now() - started).toBeLessThan(50);
  });
});
