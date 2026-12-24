import { describe, expect, test } from 'bun:test';
import { translate, type MessageKey } from './index';

// GAP-MOD18-09 (P-0978, TRX-753; TRX-036): the SUS statements, the scale labels and the trust
// question A35 records against. q1–q10 are the standard published SUS items (Brooke, 1996),
// verbatim; the scale's ends are SUS's own and .2–.4 conventional Likert labels.
describe('the research questionnaire copy', () => {
  const keys = [
    ...Array.from({ length: 10 }, (_, i) => `research.sus.q${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `research.sus.scale.${i + 1}`),
    'research.trust.question',
  ] as MessageKey[];

  test('every key TRX-036 names has its English text', () => {
    for (const key of keys) {
      const text = translate('en', key);
      expect({ key, set: text !== key && text.trim().length > 0 }).toEqual({ key, set: true });
    }
  });

  test('the SUS items alternate as the standard scoring assumes: odd positive, even negative', () => {
    expect(translate('en', 'research.sus.q1' as MessageKey)).toBe(
      'I think that I would like to use this system frequently.',
    );
    expect(translate('en', 'research.sus.q2' as MessageKey)).toBe(
      'I found the system unnecessarily complex.',
    );
    expect(translate('en', 'research.sus.scale.1' as MessageKey)).toBe('Strongly disagree');
    expect(translate('en', 'research.sus.scale.5' as MessageKey)).toBe('Strongly agree');
  });
});
