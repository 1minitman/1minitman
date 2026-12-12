import { describe, expect, test } from 'bun:test';
import { identifierQuery } from './masking';
import { directoryScope, searchOf } from './directory';

describe('searchOf (rule 4)', () => {
  test('a full e-mail or E.164 phone is an identifier search; blank is none', () => {
    expect(searchOf(' Ada.Obi@Example.test ', identifierQuery)).toEqual({
      kind: 'email',
      value: 'ada.obi@example.test',
    });
    expect(searchOf('+2348031234567', identifierQuery)).toMatchObject({ kind: 'phone' });
    expect(searchOf(undefined, identifierQuery)).toBeNull();
    expect(searchOf('   ', identifierQuery)).toBeNull();
  });

  test('eight hex characters match an id suffix; anything else is a nickname prefix, lower-cased', () => {
    expect(searchOf('1A2B3C4D', identifierQuery)).toEqual({ kind: 'id', value: '1a2b3c4d' });
    expect(searchOf('Chi', identifierQuery)).toEqual({ kind: 'nickname', value: 'chi' });
    // A partial e-mail is not an identifier: it falls through to the nickname prefix.
    expect(searchOf('ada@', identifierQuery)).toEqual({ kind: 'nickname', value: 'ada@' });
  });
});

describe('directoryScope (MOD-01 rule 2)', () => {
  test('a global grant sees everything', () => {
    expect(
      directoryScope([
        { kind: 'country', value: 'NG' },
        { kind: 'global', value: null },
      ]),
    ).toEqual({ kind: 'all' });
  });

  test('countries and cities are united; own and queue name no member; bad values are ignored', () => {
    expect(
      directoryScope([
        { kind: 'country', value: 'ng' },
        { kind: 'country', value: 'NG' },
        { kind: 'city', value: '3' },
        { kind: 'city', value: 'lagos' },
        { kind: 'own', value: null },
        { kind: 'queue', value: 'q1' },
      ]),
    ).toEqual({ kind: 'some', countries: ['NG'], cities: [3] });
  });

  test('no usable scope sees nothing, never everything', () => {
    expect(directoryScope([])).toEqual({ kind: 'none' });
    expect(directoryScope([{ kind: 'own', value: null }])).toEqual({ kind: 'none' });
    expect(directoryScope([{ kind: 'country', value: null }])).toEqual({ kind: 'none' });
  });
});
