import { describe, expect, test } from 'bun:test';
import { checkRulePattern, RULE_PATTERN_MAX_LENGTH } from './pattern';

// MOD-09 rule 29 (P-0482): the static complexity check of `regex` abuse rules.

const SEEDED = [
  '(\\+?\\d[\\d\\s-]{4,}\\d|@[a-z0-9_.]{3,}|https?://|www\\.|\\.(com|ng|net|org)(\\W|$)|whatsapp|telegram|instagram|snapchat|wa\\.me|t\\.me)',
  '(send (me )?money|bank|account number|gift ?card|crypto|usdt|airtime)',
];

describe('MOD-09 rule 29: regex rules pass a complexity check before they run', () => {
  test('rule 29: the seeded regex rules pass', () => {
    for (const pattern of SEEDED) expect(checkRulePattern(pattern)).toEqual({ ok: true });
  });

  test('rule 29: plain patterns pass', () => {
    for (const pattern of [
      'abc',
      'a+b*c?',
      'a{2,5}b{3}c{1,}',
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
