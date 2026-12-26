import type * as I18n from '@1minitman/i18n';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { lookup, setPublished, t } from './i18n';
import { setLocale } from './locale';

// The pcm and fr catalogues are empty until native review, so French text is given here.
vi.mock('@1minitman/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  return {
    ...actual,
    translate: vi.fn((locale: string, key: string) =>
      locale === 'fr' && key === 'common.retry'
        ? 'Réessayer'
        : actual.translate(locale as 'en', key as 'common.retry'),
    ),
  };
});

afterEach(() => {
  setLocale('en');
  setPublished({});
});

describe('t() reads the active locale (P-1090)', () => {
  test('the bundled catalogue of the active locale, English for a key it lacks', () => {
    expect(t('common.retry')).not.toBe('Réessayer');
    setLocale('fr');
    expect(t('common.retry')).toBe('Réessayer');
    expect(lookup('common.retry')).toBe('Réessayer');
    expect(t('maintenance.expectedBack', { time: '02:30 WAT' })).toBe('Expected back by 02:30 WAT');
    setLocale('en');
    expect(t('common.retry')).not.toBe('Réessayer');
  });

  test('a published string still wins over the bundle', () => {
    setLocale('fr');
    setPublished({ 'common.retry': 'Encore' });
    expect(t('common.retry')).toBe('Encore');
  });
});
