import { describe, expect, test } from 'vitest';
import { initials, maskedEmail } from './identity';

describe('initials', () => {
  test('first and last word', () => {
    expect(initials('Kemi Adebayo')).toBe('KA');
    expect(initials('Ada Lovelace Byron')).toBe('AB');
  });
  test('one word gives one letter, and spaces are ignored', () => {
    expect(initials('  ada  ')).toBe('A');
  });
  test('an empty name gives nothing', () => {
    expect(initials('')).toBe('');
  });
  test('a letter outside the basic plane stays whole', () => {
    expect(initials('𝒜da Byron')).toBe('𝒜B');
  });
});

describe('maskedEmail', () => {
  test('keeps the first letter and the domain', () => {
    expect(maskedEmail('kemi@1minit.com')).toBe('k••••@1minit.com');
  });
  test('an address without a local part or @ shows nothing of it', () => {
    expect(maskedEmail('@1minit.com')).toBe('••••');
    expect(maskedEmail('not-an-address')).toBe('••••');
  });
});
