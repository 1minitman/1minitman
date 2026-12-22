import { describe, expect, test } from 'bun:test';

// P-0809 and P-0825 (#799's review): main.ts must hand the chat reads, the send and the request
// card the real chat signer, with the variant signer for attachments and the cards' photo signer
// for photos, and the intro service its media signing. chat.integration and intro.integration
// prove what the signer does; a wiring slip would leave every URL null without failing them.
// main.ts starts the server when imported, so this reads it, as privacy/deletion-wiring.test.ts
// does.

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

describe('the chat signer as main.ts wires it', () => {
  test('attachments through the variant signer, photos through the cards’ signer; no null signer left', async () => {
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    expect(main).toContain(
      'const chatSigner = postgresChatSigner(database, variantSigner, cardPhotoSigner);',
    );
    // The cards' signer is built before the chat signer that takes it.
    expect(main.indexOf('const cardPhotoSigner = ')).toBeLessThan(
      main.indexOf('const chatSigner = '),
    );
    expect(main).not.toContain('nullChatSigner');
    for (const name of ['createChatReads', 'createMessageSender', 'createDirectSpecs']) {
      expect({ name, wired: callOf(main, name).includes('signer: chatSigner') }).toEqual({
        name,
        wired: true,
      });
    }
    expect(callOf(main, 'createIntroService')).toContain(
      'signMedia: chatMediaSigning(variantSigner)',
    );
  });
});
