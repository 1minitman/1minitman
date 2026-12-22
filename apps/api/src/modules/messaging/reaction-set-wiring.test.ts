import { describe, expect, test } from 'bun:test';

// P-0805 (GAP-MOD08-09): main.ts must hand the conversation actions the live `chat.reaction_set`,
// read at each reaction, so an admin's list (A24) takes effect with no deploy. actions.test.ts
// proves what the service does with it. main.ts starts the server when imported, so this reads
// it, as privacy/deletion-wiring.test.ts does.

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

describe('the chat reaction set as main.ts wires it', () => {
  test('the actions read chat.reaction_set from the live remote config at each reaction', async () => {
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    expect(callOf(main, 'createConversationActions')).toContain(
      "reactionSet: () => platformConfig.remoteConfig.get('chat.reaction_set')",
    );
  });
});
