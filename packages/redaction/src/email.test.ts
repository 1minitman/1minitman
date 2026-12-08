import { describe, expect, test } from 'bun:test';
import { scrubEmails, scrubEmailsAndEncoded } from './email';
import { REDACTED } from './keys';

const R = REDACTED;

// The rule the scanner must equal, written the plain way: one pattern, tried from every character.
const PLAIN = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[A-Za-z]{2,}/g;
const PLAIN_AND_ENCODED = /[^\s@"'<>(),;:]+(?:@|%40)[^\s@"'<>(),;:]+\.[A-Za-z]{2,}/gi;

describe('scrubEmails', () => {
  const cases: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
    ['no sign, untouched', 'Could not load the plan list', 'Could not load the plan list'],
    ['an address', 'mail to ada@example.com now', `mail to ${R} now`],
    ['an address in brackets', '<ada@example.com>', `<${R}>`],
    ['sub-domains, to the last ending', 'ada@mail.example.co.uk.', `${R}.`],
    ['the ending needs two letters', 'ada@example.c', 'ada@example.c'],
    ['the domain needs a character', 'ada@.com', 'ada@.com'],
    ['the local part needs a character', '@example.com', '@example.com'],
    ['two signs: the second run is the local part', 'a@b@example.com', `a@${R}`],
    ['two addresses with a comma', 'a@x.com,b@y.org', `${R},${R}`],
    ['the encoded sign is left to the report rule', 'ada%40example.com', 'ada%40example.com'],
    ['digits after the ending stay', 'ada@example.com123', `${R}123`],
  ];
  for (const [name, input, expected] of cases) {
    test(name, () => {
      expect(scrubEmails(input)).toBe(expected);
      expect(input.replace(PLAIN, R)).toBe(expected);
    });
  }
});

describe('scrubEmailsAndEncoded', () => {
  const cases: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
    ['an encoded address', 'email=ada%40example.com&x=1', `${R}&x=1`],
    ['a plain address', 'mail to ada@example.com now', `mail to ${R} now`],
    ['the plain sign is tried first', 'a%40b.com@example.org', R],
    ['the encoded sign, when the plain one fails', 'a%40b.com@example', `${R}@example`],
    ['a second address where the first ended', 'a%40b.com1%40c.org', R],
    ['what is left after a match is tried again', 'a@b.co1%40c.org,z', `${R},z`],
    ['the local part needs a character', '%40example.com', '%40example.com'],
    ['a second encoded sign serves when the first has no local part', '%40a%40b.com', R],
    ['the domain needs a character', 'ada%40.com', 'ada%40.com'],
  ];
  for (const [name, input, expected] of cases) {
    test(name, () => {
      expect(scrubEmailsAndEncoded(input)).toBe(expected);
      expect(input.replace(PLAIN_AND_ENCODED, R)).toBe(expected);
    });
  }
});

describe('the scanner equals the plain pattern', () => {
  // A fixed sequence, so a failure names a string that fails again.
  const sequence = (seed: number) => () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const PARTS = [
    ...['a', 'b', 'Z', '9', '1', '.', '.', '@', '@', '%40', '%40', '%4', '40', '-', '_'],
    ...[' ', ' ', ',', ';', ':', '"', "'", '<', '>', '(', ')', '\n', ' ', '/', '?', '='],
    ...['com', '.co', '.c', 'x.org', 'a@b.co', 'a%40b.co', 'é', '+'],
  ];

  test('on 60,000 strings built from the characters the rule turns on', () => {
    const next = sequence(20261208);
    for (let index = 0; index < 60_000; index += 1) {
      let text = '';
      const length = 1 + Math.floor(next() * 12);
      for (let part = 0; part < length; part += 1) {
        text += PARTS[Math.floor(next() * PARTS.length)];
      }
      if (scrubEmails(text) !== text.replace(PLAIN, R)) {
        throw new Error(`scrubEmails differs on ${JSON.stringify(text)}`);
      }
      if (scrubEmailsAndEncoded(text) !== text.replace(PLAIN_AND_ENCODED, R)) {
        throw new Error(`scrubEmailsAndEncoded differs on ${JSON.stringify(text)}`);
      }
    }
  });
});
