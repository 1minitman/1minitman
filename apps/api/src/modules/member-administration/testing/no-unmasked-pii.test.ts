import { describe, expect, test } from 'bun:test';
import { maskedMember, maskIp, maskUserAgent } from '../domain/masking';
import { assertNoUnmaskedPii, findUnmaskedPii, type PiiSubject } from './no-unmasked-pii';

// The rule-3 check other tasks' tests import (MOD-05-API-02, -03). Synthetic values only.

const member: PiiSubject = {
  email: 'Ada.Synthetic@Example.test',
  phone: '+2348030000123',
  phoneDialCode: '+234',
  birthDate: '1995-06-15',
  firstName: 'Adaeze',
  lastName: 'Okafor',
  ips: ['102.89.34.7', '2001:db8::7'],
};

describe('findUnmaskedPii', () => {
  test('finds each kind, deep in objects and arrays, naming the path', () => {
    const json = {
      header: { email: 'ada.synthetic@example.test' },
      tabs: [
        { phone: '+2348030000123' },
        { note: 'call 0803 000 0123 back' },
        { born: '1995-06-15' },
        { greeting: 'Hello adaeze!' },
        { 'last name': 'OKAFOR' },
        { devices: [{ ip: '102.89.34.7' }, { ip: '2001:DB8::7' }] },
      ],
    };
    expect(findUnmaskedPii(json, member)).toEqual([
      '$.header.email: email',
      '$.tabs[0].phone: phone',
      '$.tabs[1].note: phone',
      '$.tabs[2].born: birth date',
      '$.tabs[3].greeting: first name',
      '$.tabs[4]["last name"]: last name',
      '$.tabs[5].devices[0].ip: ip',
      '$.tabs[5].devices[1].ip: ip',
    ]);
  });

  test('phone in E.164 digits, national with or without the trunk 0, and as a number', () => {
    for (const shown of ['2348030000123', '8030000123', '08030000123', '+234 (803) 000-0123']) {
      expect(findUnmaskedPii({ shown }, member)).toEqual(['$.shown: phone']);
    }
    expect(findUnmaskedPii({ shown: 8030000123 }, member)).toEqual(['$.shown: phone']);
    // Without the dial code every short prefix is tried.
    expect(findUnmaskedPii({ shown: '08030000123' }, { phone: '+2348030000123' })).toEqual([
      '$.shown: phone',
    ]);
  });

  test('a name only as a whole word, and only when longer than two characters', () => {
    expect(findUnmaskedPii({ x: 'Adaezeh and Okaforo' }, member)).toEqual([]);
    expect(findUnmaskedPii({ x: 'Bo was here' }, { firstName: 'Bo' })).toEqual([]);
    expect(findUnmaskedPii({ x: 'Émeka' }, { firstName: 'émeka' })).toEqual(['$.x: first name']);
  });

  test('an IPv4 address does not match a longer one', () => {
    expect(findUnmaskedPii({ ip: '102.89.34.70' }, member)).toEqual([]);
    expect(findUnmaskedPii({ ip: '1102.89.34.7' }, member)).toEqual([]);
  });

  test('passes masked output, the masks of every kind', () => {
    const masked = {
      ...maskedMember(
        {
          email: member.email!,
          phone: member.phone!,
          phoneDialCode: '+234',
          birthDate: member.birthDate!,
          firstName: member.firstName!,
          lastName: member.lastName!,
        },
        new Date('2026-12-12T00:00:00Z'),
      ),
      devices: [{ ip: maskIp('102.89.34.7') }, { ip: maskIp('2001:db8::7') }],
      consent: { user_agent: maskUserAgent('Mozilla/5.0 (Linux; Android 14) Chrome/131.0') },
      member_id: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-12-12T09:00:00.000Z',
      nothing: null,
      flag: true,
    };
    expect(findUnmaskedPii(masked, member)).toEqual([]);
    expect(() => assertNoUnmaskedPii(masked, member)).not.toThrow();
  });

  test('fields left out are not searched for; dates are read as ISO text', () => {
    expect(findUnmaskedPii({ email: 'ada.synthetic@example.test' }, {})).toEqual([]);
    expect(findUnmaskedPii({ at: new Date('1995-06-15T00:00:00Z') }, member)).toEqual([
      '$.at: birth date',
    ]);
  });
});

describe('assertNoUnmaskedPii', () => {
  test('throws listing every finding', () => {
    expect(() =>
      assertNoUnmaskedPii({ a: 'ada.synthetic@example.test', b: ['1995-06-15'] }, member),
    ).toThrow('unmasked PII:\n$.a: email\n$.b[0]: birth date');
  });
});
