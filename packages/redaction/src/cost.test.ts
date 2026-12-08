import { describe, expect, test } from 'bun:test';
import { redactText, scrubText } from './index';

/**
 * One unbroken token of 50,000 characters must scrub in well under 100 ms (GAP-MOD00-71). Before,
 * four patterns cost the square of the length: such a token took the server rule about 0.4 s and
 * the report rule seconds. Each shape below made one of them read the token again and again.
 */
const LENGTH = 50_000;
const BUDGET_MS = 100;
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

/** The best of five runs: one slow run on a busy machine says nothing about the rule. */
const best = (run: () => unknown): number => {
  let least = Infinity;
  for (let attempt = 0; attempt < 5; attempt += 1) {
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

    // The budget above depends on the machine; this does not. Four times the text may cost about
    // four times as long. A rule that reads the token again from every character costs sixteen
    // times as long. Times under a millisecond are counted as one, so that noise is not a ratio.
    test(`${name}: four times the length costs well under sixteen times as long`, () => {
      const longer = text.repeat(4);
      for (const rule of [redactText, scrubText]) {
        const short = Math.max(
          best(() => rule(text)),
          1,
        );
        expect(best(() => rule(longer)) / short).toBeLessThan(8);
      }
    });
  }
});
