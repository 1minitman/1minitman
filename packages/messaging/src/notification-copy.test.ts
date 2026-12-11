import { describe, expect, test } from 'bun:test';
import {
  sampleArguments,
  TEMPLATE_COPY,
  templateKeys,
  translate,
  type MessageKey,
  type TemplateCode,
} from '@1minitman/i18n';
import { argumentsOf, renderCopy } from './render';

// MOD-11-DB-01c, done when: every one of the 47 templates renders in en with its sample
// arguments (TRX-176) through the delivery's own renderer, with no key missing and nothing
// left in braces. A key with arguments is ICU (`is_icu`), as migration 0034 seeds it.
/** The en text of a key, or undefined when the bundle lacks it. */
const english = (key: string): string | undefined => translate('en', key as MessageKey);
const CODES = Object.keys(TEMPLATE_COPY) as TemplateCode[];

describe('every notification template renders in en (MOD-11-DB-01c)', () => {
  test.each(CODES)('%s', (code) => {
    const values = sampleArguments(code);
    for (const key of templateKeys(code)) {
      const value = english(key);
      expect({ key, present: value !== undefined }).toEqual({ key, present: true });
      const copy = { value: value ?? '', isIcu: /\{[a-z_]+\}/.test(value ?? '') };
      const rendered = renderCopy(copy, values);
      expect({ key, rendered: rendered.ok }).toEqual({ key, rendered: true });
      if (rendered.ok) {
        expect({ key, braces: /[{}]/.test(rendered.text) }).toEqual({ key, braces: false });
        expect(rendered.text.trim().length).toBeGreaterThan(0);
      }
    }
  });

  test('a template without one of its arguments is held, as delivery holds it', () => {
    const value = english('n18.body') ?? '';
    expect(argumentsOf({ value, isIcu: true })).toEqual(['device', 'city']);
    expect(renderCopy({ value, isIcu: true }, { device: 'Tecno Spark 10' })).toEqual({
      ok: false,
      reason: 'missing_value',
      name: 'city',
    });
    expect(renderCopy({ value, isIcu: true }, sampleArguments('N18'))).toEqual({
      ok: true,
      text: 'Tecno Spark 10 in Abuja. Was this you?',
    });
  });
});
