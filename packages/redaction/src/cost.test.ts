import { describe, expect, test } from 'bun:test';
import { redactText, scrubText } from './index';

/**
 * One unbroken token of 50,000 characters must scrub in well under 100 ms (GAP-MOD00-71). Before,
 * three patterns cost the square of the length: such a token took the server rule about 0.4 s and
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
];

const elapsed = (run: () => unknown): number => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

describe('scrubbing cost on one long token', () => {
  for (const [name, text] of SHAPES) {
    test(name, () => {
      expect(text.length).toBeGreaterThanOrEqual(LENGTH);
      expect(elapsed(() => redactText(text))).toBeLessThan(BUDGET_MS);
      expect(elapsed(() => scrubText(text))).toBeLessThan(BUDGET_MS);
    });
  }
});
