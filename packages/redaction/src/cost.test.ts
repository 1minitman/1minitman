import { describe, expect, test } from 'bun:test';
import { redactText, scrubText } from './index';

/**
 * One unbroken token of 50,000 characters must scrub in well under 100 ms (GAP-MOD00-71). Before,
 * four patterns cost the square of the length: such a token took the server rule about 0.4 s and
 * the report rule seconds. Each shape below made one of them read the token again and again.
 */
const LENGTH = 50_000;
const BUDGET_MS = 100;
const LONG_LENGTH = 8 * LENGTH;
const LONG_BUDGET_MS = 2_000;
const fill = (unit: string): string =>
  unit.repeat(Math.ceil(LENGTH / unit.length)).slice(0, LENGTH);

const SHAPES: ReadonlyArray<readonly [name: string, text: string]> = [
  ['letters (e-mail rule, key and value rule)', fill('a')],
  ['digits then a letter', `${fill('1')}x`],
  ['words joined by dots', fill('ab.')],
  ['words joined by hyphens', fill('a-')],
  ['a long local part before a sign with no address', `${fill('a')}@x`],
  ['a long domain with no ending', `x@${fill('a')}`],
  ['encoded signs with no address (report rule)', fill('a%40')],
  ['encoded signs only', fill('%40')],
  ['an address, then encoded signs', `a%40b.co${fill('%40')}`],
  ['a path of many slashes with no query string', fill('aB3+/=')],
  ['a path of many segments', fill('/a')],
  ['a name before many spaces', `a${fill(' ')}`],
  ['digits and dots before a name', `${fill('9.')}a=1`],
  ['a quote then letters', `"${fill('a')}`],
  ['an invite path', `/invites/${fill('a')}`],
  ['a bearer value', `Bearer ${fill('a')}`],
  ['a token-like start', `eyJ${fill('a')}`],
  ['token-like starts joined by hyphens', fill('eyJ-')],
  ['token-like starts joined by hyphens, then a dot', `${fill('eyJ-')}.`],
  ['token-like starts joined by dots', fill('eyJ.')],
];

/** The best of a few runs: one slow run on a busy machine says nothing about the rule. */
const best = (run: () => unknown, attempts = 5): number => {
  let least = Infinity;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const start = performance.now();
    run();
    least = Math.min(least, performance.now() - start);
  }
  return least;
};

describe('scrubbing cost on one long token', () => {
  for (const [name, text] of SHAPES) {
    test(`${name}: under ${BUDGET_MS} ms`, () => {
      expect(text.length).toBeGreaterThanOrEqual(LENGTH);
      expect(best(() => redactText(text))).toBeLessThan(BUDGET_MS);
      expect(best(() => scrubText(text))).toBeLessThan(BUDGET_MS);
    });

    // A second check with room on both sides, so that neither a busy machine nor a slow one
    // decides it. Eight times the text costs about eight times as long when each run is read
    // once, and sixty-four times as long when the token is read again from every character: the
    // slowest shape here takes tens of milliseconds, and the mildest of the old patterns took
    // more than nine seconds.
    test(`${name}: ${LONG_LENGTH.toLocaleString('en')} characters under ${LONG_BUDGET_MS} ms`, () => {
      const longer = text.repeat(LONG_LENGTH / LENGTH);
      expect(best(() => redactText(longer), 2)).toBeLessThan(LONG_BUDGET_MS);
      expect(best(() => scrubText(longer), 2)).toBeLessThan(LONG_BUDGET_MS);
    });
  }
});
