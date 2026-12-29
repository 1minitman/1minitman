import { describe, expect, test } from 'bun:test';
import { compileRulePattern } from './match';

// P-1194 (GAP-MOD09-12): the one compile the API's evaluator and the app's rule-pack check share.

const matches = (kind: string, pattern: string | null, text: string): boolean | null => {
  const compiled = compileRulePattern({ kind, pattern });
  return compiled.ok ? compiled.regex.test(text) : null;
};

describe('compileRulePattern', () => {
  test('keyword terms match whole, case-insensitive, where no letter or digit touches them', () => {
    expect(matches('keyword', 'admin|support', 'ADMIN')).toBe(true);
    expect(matches('keyword', 'admin|support', 'x.admin')).toBe(true);
    expect(matches('keyword', 'admin|support', 'x_admin')).toBe(true);
    expect(matches('keyword', 'admin|support', 'badminton')).toBe(false);
    expect(matches('keyword', 'admin|support', '1admin')).toBe(false);
    expect(matches('keyword', 'admin|support', 'supporter')).toBe(false);
    // A letter outside ASCII is a letter too.
    expect(matches('keyword', 'admin', 'éadmin')).toBe(false);
  });

  test('keyword terms are literal, trimmed, and blank terms are ignored', () => {
    expect(matches('keyword', 'a.b', 'axb')).toBe(false);
    expect(matches('keyword', 'a.b', 'x a.b y')).toBe(true);
    expect(matches('keyword', ' spam |', 'no spam here')).toBe(true);
    expect(compileRulePattern({ kind: 'keyword', pattern: ' | ' })).toEqual({
      ok: false,
      reason: 'compile',
    });
  });

  test('regex rules match case-insensitively once the complexity check passes', () => {
    expect(matches('regex', '@temp[a-z]*\\.org$', 'x@TempMail.org')).toBe(true);
    expect(matches('regex', '@temp[a-z]*\\.org$', 'x@example.org')).toBe(false);
    expect(compileRulePattern({ kind: 'regex', pattern: '(a+)+' })).toEqual({
      ok: false,
      reason: 'complexity',
    });
    expect(compileRulePattern({ kind: 'regex', pattern: '(' })).toEqual({
      ok: false,
      reason: 'compile',
    });
  });

  test('no pattern, and the kinds with no pattern, do not compile', () => {
    expect(compileRulePattern({ kind: 'keyword', pattern: null })).toEqual({
      ok: false,
      reason: 'compile',
    });
    expect(compileRulePattern({ kind: 'velocity', pattern: 'x' })).toEqual({
      ok: false,
      reason: 'compile',
    });
    expect(compileRulePattern({ kind: 'classifier', pattern: 'x' })).toEqual({
      ok: false,
      reason: 'compile',
    });
  });
});
