import { describe, expect, test } from 'bun:test';
import { argumentsOf, buildLink, plainValues, renderCopy } from './render';

// MOD-11-WRK-01a (TRX-149): v1 renders plain text. ICU plural, selectordinal and select render
// through `intl-messageformat` since GAP-MOD11-19 (MOD-11-API-followup-icu-plurals, P-0337).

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

  test('a quoted brace is literal text', () => {
    expect(renderCopy(icu("Literal '{braces}' here"), {})).toEqual({
      ok: true,
      text: 'Literal {braces} here',
    });
  });

  test("plural forms follow the copy's locale, with exact matches and # as a number", () => {
    const days = '{count, plural, =0 {no days} one {# day} other {# days}}';
    const en = (count: string) => renderCopy(icu(days), { count });
    expect([en('0'), en('1'), en('2'), en('1000')]).toEqual([
      { ok: true, text: 'no days' },
      { ok: true, text: '1 day' },
      { ok: true, text: '2 days' },
      { ok: true, text: '1,000 days' },
    ]);
    // French counts 0 and 1.5 as "one"; English counts both as "other".
    const fr = '{count, plural, one {# jour} other {# jours}}';
    expect(renderCopy({ ...icu(fr), locale: 'fr' }, { count: '1.5' })).toEqual({
      ok: true,
      text: '1,5 jour',
    });
    expect(renderCopy(icu(fr), { count: '1.5' })).toEqual({ ok: true, text: '1.5 jours' });
  });

  test('select and selectordinal, nested arguments included', () => {
    const value =
      '{kind, select, email {We e-mailed {name}} other {We texted {name}}}: your {n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}} try';
    expect(renderCopy(icu(value), { kind: 'email', name: 'Ada', n: '2' })).toEqual({
      ok: true,
      text: 'We e-mailed Ada: your 2nd try',
    });
    expect(renderCopy(icu(value), { kind: 'sms', name: 'Ada', n: '3' })).toEqual({
      ok: true,
      text: 'We texted Ada: your 3rd try',
    });
    expect(argumentsOf(icu(value))).toEqual(['kind', 'name', 'n']);
  });

  test('a date or time argument is not rendered, even with a value (no defined input)', () => {
    // A timestamp in text would format as a date; delivery still refuses: a row's values have no
    // defined date input, so what the member would read is not decided.
    for (const value of ['Sent {when, date, short}', 'At {when, time}', 'Due {when, date}']) {
      expect(renderCopy(icu(value), { when: '1765411200000' })).toEqual({
        ok: false,
        reason: 'unrenderable',
      });
    }
  });

  test('a missing value, a nested one included, or a count that is not a number is named', () => {
    const value = '{count, plural, one {# message from {sender}} other {# messages}}';
    expect(renderCopy(icu(value), { count: '1' })).toEqual({
      ok: false,
      reason: 'missing_value',
      name: 'sender',
    });
    for (const count of ['two', '', 'NaN']) {
      expect(renderCopy(icu(value), { count, sender: 'A' })).toEqual({
        ok: false,
        reason: 'missing_value',
        name: 'count',
      });
    }
  });

  test('malformed ICU, a plural without other, or a date argument is not rendered', () => {
    for (const value of [
      'Hello {name',
      '{count, plural, one {# day}}',
      '{count, plural, one {# day} other {# days}',
      'Sent {when, date, short}',
    ]) {
      expect(renderCopy(icu(value), { name: 'A', count: '1', when: '2026-12-11' })).toEqual({
        ok: false,
        reason: 'unrenderable',
      });
      expect(argumentsOf(icu(value)).length).toBeLessThanOrEqual(1);
    }
    expect(argumentsOf(icu('Hello {name'))).toEqual([]);
  });

  test('an argument with no value is named', () => {
    expect(renderCopy(icu('Hello {name}, {other}'), { name: 'A' })).toEqual({
      ok: false,
      reason: 'missing_value',
      name: 'other',
    });
  });
});

test('argumentsOf lists each argument of an ICU string once, in order of use', () => {
  expect(argumentsOf(icu('{a} and {b_2}, {a} again'))).toEqual(['a', 'b_2']);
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

  test('the base loses its trailing slashes, however many, and nothing else (P-0336)', () => {
    const url = (base: string) => buildLink('/account/security', base, {});
    for (const base of ['https://x.test', 'https://x.test/', 'https://x.test///']) {
      expect(url(base)).toEqual({ kind: 'link', url: 'https://x.test/account/security' });
    }
    expect(url('https://x.test/app//')).toEqual({
      kind: 'link',
      url: 'https://x.test/app/account/security',
    });
  });

  test('a long run of slashes inside the base takes linear time (code scanning alert #13)', () => {
    const base = `https://x.test${'/'.repeat(200_000)}x`;
    const started = performance.now();
    const link = buildLink('/a', base, {});
    // The regular expression this replaced took over a second on a quarter of this input.
    expect(performance.now() - started).toBeLessThan(250);
    expect(link).toEqual({ kind: 'link', url: `${base}/a` });
  });
});

test('plainValues keeps text, numbers and booleans, never a sealed param or an object', () => {
  expect(
    plainValues({ name: 'A', n: 3, ok: true, token_enc: 'c2VhbGVk', nested: { a: 1 }, none: null }),
  ).toEqual({ name: 'A', n: '3', ok: 'true' });
});
