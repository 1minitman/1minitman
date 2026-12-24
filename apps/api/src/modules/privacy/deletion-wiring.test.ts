import { describe, expect, test } from 'bun:test';

// P-0801 (GAP-MOD16-33; reviewer's mutant on #792): main.ts must hand the deletion service the
// account signal, so a request or a Keep reaches the member's sockets with the new status, as
// deletions.test.ts and privacy-deletions.integration.test.ts prove the service sends it. main.ts
// starts the server when imported, so this reads it, as discovery/pending-wiring.test.ts does.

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

describe('account deletion as main.ts wires it', () => {
  test('a request or a Keep goes to the account signal with the new status', async () => {
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    const call = callOf(main, 'createMemberDeletion');
    expect(call).toContain(
      'statusChanged: (memberId, status) => accountSignal.changed(memberId, status)',
    );
    // The account signal is the shared one (MOD-05), built once before the modules.
    expect(main).toContain('const accountSignal = createAccountSignal(');
    expect(main.indexOf('const accountSignal = createAccountSignal(')).toBeLessThan(
      main.indexOf('createMemberDeletion('),
    );
  });
});
