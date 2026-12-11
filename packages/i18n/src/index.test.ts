import { describe, expect, test } from 'bun:test';
import {
  createTranslator,
  DEFAULT_LOCALE,
  isLocale,
  LOCALES,
  TEMPLATE_COPY,
  translate,
  type TemplateCode,
} from './index';
import en from './locales/en.json';
import fr from './locales/fr.json';
import pcm from './locales/pcm.json';

describe('locales', () => {
  test('en, pcm and fr, with en as the default', () => {
    expect([...LOCALES]).toEqual(['en', 'pcm', 'fr']);
    expect(DEFAULT_LOCALE).toBe('en');
    expect(isLocale('pcm')).toBe(true);
    expect(isLocale('de')).toBe(false);
    expect(isLocale(undefined)).toBe(false);
  });

  test('pcm and fr fall back to English for a key they do not have', () => {
    expect(translate('fr', 'common.retry')).toBe(en['common.retry']);
    expect(createTranslator('pcm')('brand.name')).toBe('1minitman');
  });

  test('pcm and fr only hold keys that exist in en', () => {
    for (const catalogue of [fr, pcm]) {
      for (const key of Object.keys(catalogue)) expect(Object.hasOwn(en, key)).toBe(true);
    }
  });

  test('every en message is non-empty text', () => {
    for (const value of Object.values(en)) expect(value.trim().length).toBeGreaterThan(0);
  });
});

// MOD-02-I18N-01 (GAP-MOD02-03): English for the keys seeded rows reference, taken from the design
// boards. They go into i18n_strings through the import command, so each must be ICU-safe: no
// placeholder except the variables named below for that key, and the typographic apostrophe,
// never the straight one, which ICU reads as a quote (1MM-STD-17).
const SEEDED_PREFIXES = [
  'vibe.',
  'ind.',
  'opt.',
  'q.',
  'prompt.',
  'report.',
  'reason.',
  'badge.',
  'sanction.',
  'media.',
  'fx.',
  'journal.cat.',
  'help.cat.',
  'help.cta.',
  'ncat.',
  'plan.',
  'product.',
];
/**
 * The only seeded keys with variables are notification copy, and each takes only arguments its
 * template declares (simple `{name}` arguments; MOD-11-DB-01c, TRX-176). The exact list per key
 * is held by `notification-copy.test.ts`.
 */
const templateArguments = (key: string): readonly string[] => {
  const code = /^([nw]\d{2})\./.exec(key)?.[1]?.toUpperCase() as TemplateCode | undefined;
  return code && TEMPLATE_COPY[code] ? TEMPLATE_COPY[code].arguments : [];
};
const placeholders = (value: string) => [...value.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);

const seeded = Object.entries(en).filter(
  ([key]) =>
    SEEDED_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    /^[nw]\d{2}\.(title|body|email\.subject|email\.body)$/.test(key),
);

describe('seeded keys (MOD-02-I18N-01)', () => {
  test('pinned: one label from each group', () => {
    const pick = Object.fromEntries(seeded);
    expect(pick['vibe.afrobeats']).toBe('Afrobeats');
    expect(pick['ind.oil_gas']).toBe('Oil & gas');
    expect(pick['opt.education.bachelors']).toBe('Bachelor’s');
    expect(pick['prompt.weekends']).toBe('On weekends you’ll find me…');
    expect(pick['report.minor']).toBe('May be under 18');
    expect(pick['help.cat.verification']).toBe('Black Badge and verification');
    expect(pick['n01.title']).toBe('Someone likes you');
    expect(pick['plan.free']).toBe('Free');
  });

  test('ICU-safe: only the named variables, no straight apostrophe', () => {
    expect(seeded.length).toBeGreaterThanOrEqual(298);
    for (const [key, value] of seeded) {
      const allowed = templateArguments(key);
      for (const name of placeholders(value))
        expect({ key, name, declared: allowed.includes(name as never) }).toEqual({
          key,
          name,
          declared: true,
        });
      // Nothing else in braces: no plural, select or stray brace.
      const rest = value.replace(/\{[a-z_]+\}/g, '');
      expect({ key, brace: /[{}]/.test(rest) }).toEqual({ key, brace: false });
      expect({ key, straight: value.includes("'") }).toEqual({ key, straight: false });
    }
  });

  test('no retired member term', () => {
    for (const [key, value] of seeded)
      expect({ key, basic: /\bBasic\b/.test(value) }).toEqual({
        key,
        basic: false,
      });
  });
});
