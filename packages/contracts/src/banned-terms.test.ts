import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BANNED_TERM_PATTERNS, bannedTermsIn } from './banned-terms';

// The CI scan's patterns (scripts/check-banned-terms.mjs, owner-reserved) and the validator's
// (banned-terms.json) are the same list: a pattern added to one fails here until the other has it.
// The JSON writes a space as `[ ]` so the scan does not match it; that is undone to compare.

/** The regex literals of the script's `BANNED` array, as source and flags. */
const scriptPatterns = (): { source: string; flags: string }[] => {
  const text = readFileSync(
    join(import.meta.dir, '../../../scripts/check-banned-terms.mjs'),
    'utf8',
  );
  const start = text.indexOf('const BANNED = [');
  const end = text.indexOf('];', start);
  expect(start).toBeGreaterThan(-1);
  const body = text.slice(start + 'const BANNED = ['.length, end);
  const out: { source: string; flags: string }[] = [];
  let at = body.indexOf('/');
  while (at >= 0) {
    let close = at + 1;
    while (close < body.length && (body[close] !== '/' || body[close - 1] === '\\')) close += 1;
    let flagsEnd = close + 1;
    while (flagsEnd < body.length && /[a-z]/.test(body[flagsEnd]!)) flagsEnd += 1;
    out.push({ source: body.slice(at + 1, close), flags: body.slice(close + 1, flagsEnd) });
    at = body.indexOf('/', flagsEnd);
  }
  return out;
};

describe('banned terms', () => {
  test('the validator list is the CI scan list', () => {
    const fromJson = BANNED_TERM_PATTERNS.map((p) => ({
      source: p.source.split('[ ]').join(' '),
      flags: p.flags,
    }));
    expect(fromJson).toEqual(scriptPatterns());
    expect(fromJson).toHaveLength(3);
  });

  test('each pattern matches its term, in any case where the scan ignores case', () => {
    const plan = ['All', 'Access'].join(' ');
    const price = ['$5', '40'].join('.');
    const badge = ['Black', 'Badge', 'subscription'].join(' ');
    expect(bannedTermsIn(`Try ${plan.toLowerCase()} now`)).toHaveLength(1);
    expect(bannedTermsIn(`only ${price} a month`)).toHaveLength(1);
    expect(bannedTermsIn(`your ${badge}`)).toHaveLength(1);
    expect(bannedTermsIn('Premium $2.50 a month; the Black Badge is one-off')).toEqual([]);
  });

  test('no pattern keeps state between calls (no g or y flag)', () => {
    for (const pattern of BANNED_TERM_PATTERNS) {
      expect({ source: pattern.source, stateful: pattern.global || pattern.sticky }).toEqual({
        source: pattern.source,
        stateful: false,
      });
    }
  });

  test('a no-break or other Unicode space between the words does not hide a term', () => {
    for (const space of [
      '\u00a0',
      '\u202f',
      '\u1680',
      '\u205f',
      '\u3000',
      '\ufeff',
      '\u2009',
      '  ',
      '\t',
      '\u200b',
      ' \u200d',
      '\u200c',
      '\u2060',
    ]) {
      expect({ space, hits: bannedTermsIn(['All', 'Access'].join(space)).length }).toEqual({
        space,
        hits: 1,
      });
    }
  });
});
