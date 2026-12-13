import { describe, expect, it } from 'vitest';
import {
  REVIEW_BLOCK_TEXT,
  characterCount,
  defaultLocale,
  icuError,
  icuErrorText,
  isLocale,
  isTranslationKey,
  previewForms,
  reviewBlock,
  sampleFor,
  tooLong,
} from './translation-editor';
import { pivot, type TranslationRow } from './translations';

const row = (
  locale: TranslationRow['locale'],
  status: TranslationRow['status'] = 'published',
  updatedBy: string | null = null,
): TranslationRow => ({
  key: 'n03.title',
  locale,
  value: 'x',
  description: null,
  is_icu: true,
  status,
  max_length: null,
  updated_by: updatedBy,
  updated_at: '2026-12-10T12:00:00.000Z',
  reviewed_by: null,
  reviewed_at: null,
});

const ME = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

describe('which locale', () => {
  it('knows the three locales and nothing else', () => {
    expect(['en', 'pcm', 'fr'].every(isLocale)).toBe(true);
    expect([undefined, 'de', 3, ''].some(isLocale)).toBe(false);
  });

  it('opens the first translated locale that needs work, else Pidgin', () => {
    const entry = (rows: TranslationRow[]) => pivot(rows)[0]!;
    expect(defaultLocale(entry([row('en'), row('pcm'), row('fr', 'draft')]))).toBe('fr');
    expect(defaultLocale(entry([row('en'), row('pcm', 'machine'), row('fr', 'draft')]))).toBe(
      'pcm',
    );
    expect(defaultLocale(entry([row('en'), row('pcm')]))).toBe('fr');
    expect(defaultLocale(entry([row('en'), row('pcm'), row('fr', 'reviewed')]))).toBe('pcm');
  });

  it('takes a key only in the catalogue’s own pattern', () => {
    expect(isTranslationKey('admin.nav.flags')).toBe(true);
    expect(isTranslationKey('n03.title_one')).toBe(true);
    expect(isTranslationKey('a')).toBe(false);
    expect(isTranslationKey('has space')).toBe(false);
    expect(isTranslationKey('x'.repeat(161))).toBe(false);
  });
});

describe('the ICU check', () => {
  it('passes a plain message, a plural with other and a tag as text', () => {
    expect(icuError('Hello {name}')).toBeNull();
    expect(icuError('{count, plural, one {# match} other {# matches}}')).toBeNull();
    expect(icuError('<b>bold</b> {x}')).toBeNull();
  });

  it('finds a plural with no other form, with its line and column', () => {
    // As the API parses (requiresOtherClause, also the parser's default): a plural without
    // "other" is an error; setting the option to false fails this case.
    expect(icuError('{count, plural, one {# item}}')).not.toBeNull();
    const error = icuError('Your {count, plural, one {# new spec} } don ready.');
    expect(error).toEqual({ code: 'MISSING_OTHER_CLAUSE', line: 1, column: 39 });
    expect(icuErrorText(error!)).toBe('ICU error at line 1, column 39: missing “other” form.');
  });

  it('words an unknown code from the code itself', () => {
    expect(icuErrorText({ code: 'EXPECT_ARGUMENT_TYPE', line: 2, column: 3 })).toBe(
      'ICU error at line 2, column 3: expect argument type.',
    );
    expect(icuErrorText(icuError('Hi {name')!)).toContain('no closing brace');
  });
});

describe('the preview', () => {
  it('gives each plural form its sample count', () => {
    expect(sampleFor('one')).toBe(1);
    expect(sampleFor('=0')).toBe(0);
    expect(sampleFor('few')).toBe(3);
    expect(sampleFor('other')).toBe(3);
    expect(sampleFor('odd')).toBe(3);
  });

  it('shows a plain message as itself, and does not parse one that is not ICU', () => {
    expect(previewForms('Hello {name}', true)).toEqual([{ label: null, text: 'Hello {name}' }]);
    expect(previewForms('{not icu', false)).toEqual([{ label: null, text: '{not icu' }]);
    expect(previewForms('{broken', true)).toBeNull();
  });

  it('shows every plural form with # as the sample', () => {
    expect(
      previewForms('{count, plural, =0 {None} one {# match} other {# matches}}', true),
    ).toEqual([
      { label: 'count = 0 (=0)', text: 'None' },
      { label: 'count = 1 (one)', text: '1 match' },
      { label: 'count = 3 (other)', text: '3 matches' },
    ]);
  });

  it('shows a select by its form, keeps tags as text, as the API does, and the other choices on their other', () => {
    expect(
      previewForms(
        '{g, select, female {<b>She</b>} other {They}} {count, plural, one {# like} other {# likes}}',
        true,
      ),
    ).toEqual([
      { label: 'g = female', text: '<b>She</b> 3 likes' },
      { label: 'g = other', text: 'They 3 likes' },
      { label: 'count = 1 (one)', text: 'They 1 like' },
      { label: 'count = 3 (other)', text: 'They 3 likes' },
    ]);
  });

  it('keeps # outside a plural and subtracts an offset', () => {
    expect(previewForms('{n, plural, offset:1 one {You} other {You and #}} and #', true)).toEqual([
      { label: 'n = 1 (one)', text: 'You and #' },
      { label: 'n = 3 (other)', text: 'You and 2 and #' },
    ]);
  });
});

describe('length', () => {
  it('counts code points, so an emoji counts once', () => {
    expect(characterCount('Hi 👋')).toBe(4);
    expect(tooLong('abcd', 3)).toBe(true);
    expect(tooLong('abc', 3)).toBe(false);
    expect(tooLong('x'.repeat(999), null)).toBe(false);
  });
});

describe('Mark reviewed', () => {
  it('is open only for someone else’s saved draft or machine text', () => {
    expect(reviewBlock(undefined, ME, false)).toBe('missing');
    expect(reviewBlock(row('pcm', 'reviewed', OTHER), ME, false)).toBe('reviewed');
    expect(reviewBlock(row('pcm', 'published', OTHER), ME, false)).toBe('published');
    expect(reviewBlock(row('pcm', 'draft', OTHER), ME, true)).toBe('changed');
    expect(reviewBlock(row('pcm', 'draft', ME), ME, false)).toBe('own');
    expect(reviewBlock(row('pcm', 'draft', OTHER), ME, false)).toBeNull();
    expect(reviewBlock(row('pcm', 'machine', null), ME, false)).toBeNull();
    expect(reviewBlock(row('pcm', 'draft', ME), undefined, false)).toBeNull();
  });

  it('has words for every reason', () => {
    expect(Object.keys(REVIEW_BLOCK_TEXT).sort()).toEqual([
      'changed',
      'missing',
      'own',
      'published',
      'reviewed',
    ]);
  });
});
