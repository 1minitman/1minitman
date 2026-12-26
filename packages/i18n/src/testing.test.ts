import { describe, expect, test } from 'bun:test';
import { translate, type MessageKey } from './index';
import { withTestString } from './testing';

describe('the test-only catalogue helper (P-1083)', () => {
  test('a key that could reach a prototype is refused and Object.prototype is untouched', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(() => withTestString('fr', key as MessageKey, 'polluted')).toThrow('refused key');
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  test('a string is set for its test and the undo restores the catalogue', () => {
    const undo = withTestString('fr', 'plan.gold', 'Or');
    expect(translate('fr', 'plan.gold')).toBe('Or');
    undo();
    expect(translate('fr', 'plan.gold')).toBe(translate('en', 'plan.gold'));
  });

  test('nested strings restore in reverse: the inner undo brings back the outer value', () => {
    const outer = withTestString('pcm', 'plan.gold', 'Gold (pcm)');
    const inner = withTestString('pcm', 'plan.gold', 'Gold again');
    expect(translate('pcm', 'plan.gold')).toBe('Gold again');
    inner();
    expect(translate('pcm', 'plan.gold')).toBe('Gold (pcm)');
    outer();
    expect(translate('pcm', 'plan.gold')).toBe(translate('en', 'plan.gold'));
  });

  test('an unknown locale is refused', () => {
    expect(() => withTestString('xx' as 'fr', 'plan.gold', 'x')).toThrow('unknown locale');
  });
});
