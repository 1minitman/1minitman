import { describe, expect, test } from 'bun:test';
import { hasDeclaredType, publicConfig, valueIfSet, type RemoteConfigRow } from './remote-config';

const row = (over: Partial<RemoteConfigRow>): RemoteConfigRow => ({
  key: 'k',
  value: 1,
  valueType: 'int',
  isPublic: true,
  ...over,
});

describe('remote_config values', () => {
  test('each value type accepts its own JSON and nothing else', () => {
    expect(hasDeclaredType(row({ valueType: 'int', value: 3 }))).toBe(true);
    expect(hasDeclaredType(row({ valueType: 'int', value: 3.5 }))).toBe(false);
    expect(hasDeclaredType(row({ valueType: 'number', value: 3.5 }))).toBe(true);
    expect(hasDeclaredType(row({ valueType: 'number', value: '3' }))).toBe(false);
    expect(hasDeclaredType(row({ valueType: 'bool', value: false }))).toBe(true);
    expect(hasDeclaredType(row({ valueType: 'bool', value: 0 }))).toBe(false);
    expect(hasDeclaredType(row({ valueType: 'string', value: '' }))).toBe(true);
    expect(hasDeclaredType(row({ valueType: 'string', value: 1 }))).toBe(false);
    expect(hasDeclaredType(row({ valueType: 'json', value: [1, { a: 2 }] }))).toBe(true);
  });

  test('JSON null is not set for every type (rule 2)', () => {
    for (const valueType of ['int', 'number', 'bool', 'string', 'json'] as const) {
      expect(valueIfSet(row({ valueType, value: null }))).toBeNull();
    }
    expect(valueIfSet(row({ value: 0 }))).toBe(0);
    expect(valueIfSet(row({ valueType: 'bool', value: false }))).toBe(false);
  });

  test('the public payload keeps set public keys only (rules 1 and 2)', () => {
    expect(
      publicConfig([
        row({ key: 'a', value: 0 }),
        row({ key: 'b', value: 5, isPublic: false }),
        row({ key: 'c', value: null }),
        row({ key: 'd', valueType: 'json', value: { x: 1 } }),
        row({ key: 'e', valueType: 'bool', value: 'yes' }),
      ]),
    ).toEqual({ a: 0, d: { x: 1 } });
  });
});
