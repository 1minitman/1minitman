import { describe, expect, test } from 'bun:test';

// GAP-MOD07-18 and -19 (P-0776; reviewer hold on #756): main.ts must wire rule 3's pending
// reactions through `pending-reactions.ts`, the same functions the end-to-end test
// (reactions.integration.test.ts) runs, so the test proves what the server does. main.ts starts the
// server when imported, so this reads it, as abuse-wiring.test.ts does.

/** The text of the call `name(` opens in `main`, up to its matching close. */
const callOf = (main: string, name: string): string => {
  const start = main.indexOf(`${name}(`);
  expect({ name, found: start >= 0 }).toEqual({ name, found: true });
  let depth = 0;
  for (let i = start + name.length; i < main.length; i += 1) {
    if (main[i] === '(') depth += 1;
    if (main[i] === ')') depth -= 1;
    if (depth === 0) return main.slice(start, i + 1);
  }
  return main.slice(start);
};

describe('rule 3 pending reactions as main.ts wires them', () => {
  test('the discovery module captures through pendingReactionCapture(); nothing captures nothing', async () => {
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    expect(callOf(main, 'createDiscoveryModule')).toContain(
      'pendingCapture: pendingReactionCapture()',
    );
    expect(main.includes('noPendingActionCapture')).toBe(false);
    expect(main.includes('capture: () => Promise.resolve()')).toBe(false);
  });

  test('the pending replay is pendingReactionReplay over the discovery reactions; no bare, empty replay', async () => {
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    expect(callOf(main, 'pendingReactionReplay')).toStartWith(
      'pendingReactionReplay(database, discovery.reactions,',
    );
    expect(main.includes('postgresPendingReplay(')).toBe(false);
    // The replay main.ts builds is the one the badge store and the badge review use.
    expect(main).toContain('postgresBadgeStore(database, pendingReplay)');
  });
});
