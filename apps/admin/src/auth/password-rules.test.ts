import { describe, expect, it } from 'vitest';
import { checkPassword, emailLocalPart, rulesAllow, strengthScore } from './password-rules';

const context = { email: 'Ada.Obi@console.test', minLength: 12 };

describe('checkPassword', () => {
  it('leaves every rule unchecked while the field is empty', () => {
    expect(checkPassword('', context)).toEqual({
      length: 'unchecked',
      email: 'unchecked',
      brand: 'unchecked',
    });
  });

  it('counts characters, not bytes, against the length from the API', () => {
    expect(checkPassword('elevenchars', context).length).toBe('not_met');
    expect(checkPassword('twelve chars', context).length).toBe('met');
    expect(checkPassword('😀'.repeat(12), context).length).toBe('met');
    expect(checkPassword('😀'.repeat(11), context).length).toBe('not_met');
  });

  it('leaves the length to the API when the setting could not be read', () => {
    const rules = checkPassword('short', { ...context, minLength: null });
    expect(rules.length).toBe('unchecked');
    expect(rulesAllow(rules)).toBe(true);
  });

  it('refuses the e-mail name and the product name in any case', () => {
    expect(emailLocalPart(context.email)).toBe('ada.obi');
    expect(checkPassword('my ADA.OBI secret phrase', context).email).toBe('not_met');
    expect(checkPassword('a 1MinIt long phrase', context).brand).toBe('not_met');
    expect(checkPassword('correct horse battery', context)).toEqual({
      length: 'met',
      email: 'met',
      brand: 'met',
    });
  });

  it('does not look for a very short e-mail name', () => {
    expect(
      checkPassword('a bc long passphrase', { email: 'bc@console.test', minLength: 12 }).email,
    ).toBe('met');
  });
});

describe('strengthScore', () => {
  it('is zero until the rules are met, then grows with length and variety', () => {
    expect(strengthScore('', context)).toBe(0);
    expect(strengthScore('short', context)).toBe(0);
    expect(strengthScore('abcdefghijkl', context)).toBe(2);
    expect(strengthScore('abcdefghijklmnop', context)).toBe(3);
    expect(strengthScore('correct horse battery', context)).toBe(4);
  });
});
