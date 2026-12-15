import { describe, expect, test } from 'bun:test';
import { formTokensFor } from '..';
import { createFormTokens, LOCAL_FORM_TOKEN_KEY } from './token';
import { stripHtml, stripHtmlDeep } from './strip-html';

const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 8).toString('base64');
const T0 = 1_797_000_000_000;

describe('form tokens', () => {
  const tokens = createFormTokens(KEY);

  test('a token checks for its own form, with the time it was issued', () => {
    const token = tokens.issue('contact', T0);
    expect(tokens.check(token, 'contact', 3600, T0 + 5_000)).toEqual({ ok: true, issuedAt: T0 });
    expect(tokens.issue('contact', T0)).not.toBe(token);
  });

  test('another form, another key, a changed time or a changed MAC is invalid', () => {
    const token = tokens.issue('contact', T0);
    const [, nonce, mac] = token.split('.');
    expect(tokens.check(token, 'safety_report', 3600, T0)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(createFormTokens(OTHER_KEY).check(token, 'contact', 3600, T0)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(tokens.check(`${T0 - 60_000}.${nonce}.${mac}`, 'contact', 3600, T0)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(tokens.check(`${T0}.${nonce}.${mac}x`, 'contact', 3600, T0)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    for (const bad of ['', 'a.b', 'a.b.c.d', `x${T0}.${nonce}.${mac}`, `${T0}..${mac}`]) {
      expect(tokens.check(bad, 'contact', 3600, T0)).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  test('older than the lifetime is expired; issued in the future is invalid', () => {
    const token = tokens.issue('contact', T0);
    expect(tokens.check(token, 'contact', 3600, T0 + 3_600_000)).toEqual({
      ok: true,
      issuedAt: T0,
    });
    expect(tokens.check(token, 'contact', 3600, T0 + 3_600_001)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(tokens.check(token, 'contact', 3600, T0 - 60_001)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(tokens.check(token, 'contact', 3600, T0 - 60_000).ok).toBe(true);
  });

  test('the key must be 32 bytes', () => {
    expect(() => createFormTokens(Buffer.alloc(16).toString('base64'))).toThrow();
  });

  test('without a key only local signs (with the fixed development key); others refuse', () => {
    const local = formTokensFor('local', '')!;
    const token = local.issue('contact', T0);
    expect(createFormTokens(LOCAL_FORM_TOKEN_KEY).check(token, 'contact', 60, T0).ok).toBe(true);
    for (const env of ['dev', 'demo', 'staging', 'production'] as const) {
      expect(formTokensFor(env, '')).toBeNull();
    }
    const set = formTokensFor('production', KEY)!;
    expect(tokens.check(set.issue('contact', T0), 'contact', 60, T0).ok).toBe(true);
  });
});

describe('HTML stripped from form text', () => {
  test('tags go; text, a lone < and non-strings stay; kept keys are untouched', () => {
    expect(stripHtml('<b>Hi</b> <script>x()</script>there')).toBe('Hi x()there');
    expect(stripHtml('2 < 3 and 5 > 4')).toBe('2 < 3 and 5 > 4');
    expect(stripHtml('a <b')).toBe('a <b');
    // Removing a nested tag must not leave a rebuilt one behind.
    expect(stripHtml('<<b>script>alert(1)<</b>/script>')).toBe('alert(1)');
    expect(stripHtml('<<<i>b>i>x')).toBe('x');
    expect(
      stripHtmlDeep(
        {
          a: '<i>x</i>',
          n: 3,
          list: ['<p>y</p>', null],
          deep: { z: '<a href="q">z</a>' },
          t: '<k>',
        },
        new Set(['t']),
      ),
    ).toEqual({ a: 'x', n: 3, list: ['y', null], deep: { z: 'z' }, t: '<k>' });
  });
});
