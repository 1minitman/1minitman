import { describe, expect, test } from 'bun:test';
import { argumentsOf, buildLink, plainValues, renderCopy } from './render';

// MOD-11-WRK-01a (TRX-149): v1 renders plain text with simple ICU arguments only.

const icu = (value: string) => ({ value, isIcu: true });

describe('renderCopy', () => {
  test('fills simple arguments and turns a doubled apostrophe into one', () => {
    expect(
      renderCopy(icu("Your code is {code}. It''s valid {minutes} minutes."), {
        code: '123456',
        minutes: '10',
      }),
    ).toEqual({ ok: true, text: "Your code is 123456. It's valid 10 minutes." });
  });

  test('a lone apostrophe is literal; a value may hold braces', () => {
    expect(renderCopy(icu("If you didn't ask, ignore {name}."), { name: '{x}' })).toEqual({
      ok: true,
      text: "If you didn't ask, ignore {x}.",
    });
  });

  test('a string that is not ICU is used as it is', () => {
    expect(renderCopy({ value: 'Hi {name}', isIcu: false }, {})).toEqual({
      ok: true,
      text: 'Hi {name}',
    });
  });

  test('plural, select or a quoted brace cannot be rendered', () => {
    for (const value of [
      '{count, plural, one {# day} other {# days}}',
      'Use the code {code} or {kind, select, a {x} other {y}}',
      "Literal '{braces}' here",
    ]) {
      expect(renderCopy(icu(value), { code: '1', count: '2', kind: 'a' })).toEqual({
        ok: false,
        reason: 'unrenderable',
      });
    }
  });

  test('an argument with no value is named', () => {
    expect(renderCopy(icu('Hello {name}, {other}'), { name: 'A' })).toEqual({
      ok: false,
      reason: 'missing_value',
      name: 'other',
    });
  });
});

test('argumentsOf lists the simple arguments of an ICU string only', () => {
  expect(argumentsOf(icu('{a} and {b_2}'))).toEqual(['a', 'b_2']);
  expect(argumentsOf({ value: '{a}', isIcu: false })).toEqual([]);
});

describe('buildLink (GAP-MOD11-14)', () => {
  test('a path on the base, each :name filled and encoded', () => {
    expect(buildLink('/invite/:token', 'https://admin.example.test/', { token: 'a b/c' })).toEqual({
      kind: 'link',
      url: 'https://admin.example.test/invite/a%20b%2Fc',
    });
  });

  test('a screen id or none is not a web link', () => {
    expect(buildLink('PM5-Security', 'https://x.test', {})).toEqual({ kind: 'none' });
    expect(buildLink('none', 'https://x.test', {})).toEqual({ kind: 'none' });
  });

  test('no base, or a value the path needs and the row lacks', () => {
    expect(buildLink('/account/security', undefined, {})).toEqual({ kind: 'no_base' });
    expect(buildLink('/invite/:token', 'https://x.test', {})).toEqual({
      kind: 'missing_value',
      name: 'token',
    });
  });
});

test('plainValues keeps text, numbers and booleans, never a sealed param or an object', () => {
  expect(
    plainValues({ name: 'A', n: 3, ok: true, token_enc: 'c2VhbGVk', nested: { a: 1 }, none: null }),
  ).toEqual({ name: 'A', n: '3', ok: 'true' });
});
