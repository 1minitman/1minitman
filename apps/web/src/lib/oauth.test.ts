import { webcrypto } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { outcomeOf } from '../auth/outcome';
import {
  appleAnswerOf,
  appleCancelled,
  clientIdsOf,
  loadScript,
  rawNonce,
  sha256Hex,
} from './oauth';

/** A document that records the scripts added to it; each script loads or fails when told. */
const fakeDocument = () => {
  const added: { src: string; onload?: () => void; onerror?: () => void }[] = [];
  const doc = {
    createElement: () => ({}) as { src: string; async: boolean },
    head: { append: (script: (typeof added)[number]) => added.push(script) },
  } as unknown as Document;
  return { doc, added };
};

describe('Google and Apple on the web app (MOD-03-WEB-01c)', () => {
  test('client ids come from the config; anything but a non-empty string is unset', () => {
    expect(
      clientIdsOf({
        google_web_client_id: 'web.apps.example.test',
        apple_services_id: 'web.example',
      }),
    ).toEqual({ google: 'web.apps.example.test', apple: 'web.example' });
    for (const oauth of [
      null,
      undefined,
      'x',
      {},
      { google_web_client_id: null, apple_services_id: '' },
      { google_web_client_id: 7 },
    ]) {
      expect(clientIdsOf(oauth)).toEqual({ google: undefined, apple: undefined });
    }
  });

  test('the raw nonce is 64 hex characters from the random bytes', () => {
    const nonce = rawNonce((bytes) => bytes.fill(0xab));
    expect(nonce).toBe('ab'.repeat(32));
    const real = rawNonce((bytes) => webcrypto.getRandomValues(bytes));
    expect(real).toMatch(/^[0-9a-f]{64}$/);
  });

  test('Apple is given the SHA-256 of the raw nonce in hex, as the API expects', async () => {
    expect(await sha256Hex('abc', webcrypto.subtle as unknown as SubtleCrypto)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  test('Apple’s answer gives the token, and the name only when Apple sends one', () => {
    expect(appleAnswerOf({ authorization: { id_token: 'apple-token' } })).toEqual({
      idToken: 'apple-token',
    });
    expect(
      appleAnswerOf({
        authorization: { id_token: 'apple-token' },
        user: { name: { firstName: ' Ada ', lastName: '' }, email: 'a@example.test' },
      }),
    ).toEqual({ idToken: 'apple-token', name: { first: 'Ada' } });
    expect(
      appleAnswerOf({
        authorization: { id_token: 'apple-token' },
        user: { name: { firstName: 'x'.repeat(150), lastName: 'Okafor' } },
      })?.name,
    ).toEqual({ first: 'x'.repeat(100), last: 'Okafor' });
    for (const answer of [null, {}, { authorization: {} }, { authorization: { id_token: '' } }]) {
      expect(appleAnswerOf(answer)).toBeUndefined();
    }
  });

  test('closing Apple’s popup is a cancel, not a failure', () => {
    expect(appleCancelled({ error: 'popup_closed_by_user' })).toBe(true);
    for (const error of [
      new Error('x'),
      { error: 'invalid_request' },
      null,
      'popup_closed_by_user',
    ]) {
      expect(appleCancelled(error)).toBe(false);
    }
  });
});

describe('loading a provider script', () => {
  test('a script is added once; later calls share the first load', async () => {
    const { doc, added } = fakeDocument();
    const first = loadScript('https://provider.example.test/a.js', doc);
    const again = loadScript('https://provider.example.test/a.js', doc);
    expect(again).toBe(first);
    expect(added).toHaveLength(1);
    expect(added[0]?.src).toBe('https://provider.example.test/a.js');
    added[0]?.onload?.();
    await expect(first).resolves.toBeUndefined();
  });

  test('a failed load is not kept, so the next try adds the script again', async () => {
    const { doc, added } = fakeDocument();
    const first = loadScript('https://provider.example.test/b.js', doc);
    added[0]?.onerror?.();
    await expect(first).rejects.toThrow('could not load');
    void loadScript('https://provider.example.test/b.js', doc);
    expect(added).toHaveLength(2);
  });
});

describe('what a sign-in answers becomes', () => {
  test('signed in, a device to confirm, a link to make, or not linked', () => {
    expect(
      outcomeOf({ status: 'signed_in', access_token: 'a', account_status: 'active' }, 'google'),
    ).toEqual({ signed: { accessToken: 'a', accountStatus: 'active' } });
    expect(
      outcomeOf({
        status: 'device_confirmation_required',
        pending_token: 'p',
        channels: ['email'],
      }),
    ).toEqual({
      step: { kind: 'confirmDevice', pending: { token: 'p', channels: ['email'] } },
    });
    expect(
      outcomeOf(
        { status: 'link_required', link_token: 'l', email_hint: 'a•••@example.test' },
        'apple',
      ),
    ).toEqual({
      step: {
        kind: 'linkAccount',
        link: { provider: 'apple', token: 'l', emailHint: 'a•••@example.test' },
      },
    });
    expect(outcomeOf({ status: 'not_linked' }, 'google')).toEqual({
      step: { kind: 'notLinked', provider: 'google' },
    });
  });

  test('answers a sign-in cannot give are unexpected', () => {
    expect(outcomeOf({ status: 'account_exists' }, 'google')).toEqual({ unexpected: true });
    expect(outcomeOf({ status: 'not_linked' })).toEqual({ unexpected: true });
    expect(outcomeOf({ status: 'link_required', link_token: 'l', email_hint: 'x' })).toEqual({
      unexpected: true,
    });
  });
});
