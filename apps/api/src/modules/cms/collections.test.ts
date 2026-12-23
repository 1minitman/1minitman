import { describe, expect, test } from 'bun:test';
import {
  categoryToken,
  clearedByEdit,
  collectionIssues,
  journalBodyIssues,
  linkCheckCleared,
} from './domain/collections';
import { mapDatabaseRefusal } from './domain/content';

// MOD-15-API-06a (P-0854, TRX-628): the A29 collections' save rules. An article body holds the
// catalogue's text and image kinds only (Q2); a press logo needs its permission; a changed press
// URL clears its link check (Q1); a category's tag is what an editor may change (Q4); a second
// featured article and a missing reference are refusals, not failures (Q6).

const M1 = '0190a000-0000-7000-8000-000000000001';

describe('journalBodyIssues', () => {
  test('rich_text and media_feature parts valid for their kind pass', () => {
    expect(
      journalBodyIssues([
        {
          kind: 'rich_text',
          content: { body: '## A heading\n\n- a list\n\n> a quote', width: 'narrow' },
        },
        {
          kind: 'media_feature',
          content: { media: M1, title: 'A photo', body: 'Words', layout: 'left' },
        },
      ]),
    ).toEqual([]);
    expect(journalBodyIssues([])).toEqual([]);
  });

  test('another kind is refused by its path; an invalid part by its field', () => {
    const issues = journalBodyIssues([
      { kind: 'rich_text', content: { body: 'Fine', width: 'wide' } },
      { kind: 'form_embed', content: { form_key: 'contact' } },
      { kind: 'cta_band', content: {} },
      { kind: 'rich_text', content: { width: 'wide' } },
    ]);
    expect(issues.map((i) => [i.path, i.code])).toEqual([
      ['body.1.kind', 'not_allowed'],
      ['body.2.kind', 'not_allowed'],
      ['body.3.content.body', 'invalid_format'],
    ]);
    expect(issues[0]!.message).toContain('rich_text or media_feature');
  });

  test('a body that is not a list, or a part without a kind', () => {
    expect(journalBodyIssues({}).map((i) => i.path)).toEqual(['body']);
    expect(journalBodyIssues([null, { content: {} }]).map((i) => i.path)).toEqual([
      'body.0.kind',
      'body.1.kind',
    ]);
  });
});

describe('collectionIssues', () => {
  test('a press logo needs its permission, on the row as it would be saved', () => {
    expect(collectionIssues('press_items', { logo_id: M1, logo_permission: false }, {})).toEqual([
      expect.objectContaining({ path: 'logo_permission', code: 'not_allowed' }),
    ]);
    expect(collectionIssues('press_items', { logo_id: M1, logo_permission: true }, {})).toEqual([]);
    expect(collectionIssues('press_items', { logo_id: null, logo_permission: false }, {})).toEqual(
      [],
    );
  });

  test('an article body is checked only when it changes; other tables have no extra rule', () => {
    const bad = [{ kind: 'cta_band', content: {} }];
    expect(collectionIssues('journal_articles', { body: bad }, { title: 'x' })).toEqual([]);
    expect(collectionIssues('journal_articles', { body: bad }, { body: bad })).toHaveLength(1);
    expect(collectionIssues('faqs', { question: 'Q?' }, { question: 'Q?' })).toEqual([]);
    expect(collectionIssues('site_pages', {}, {})).toEqual([]);
  });
});

describe('linkCheckCleared', () => {
  const row = { url: 'https://a.example/x', link_status: 200, link_checked_at: 'then' };
  test('a new press URL clears the check; the same URL or another field keeps it', () => {
    expect(linkCheckCleared('press_items', row, { url: 'https://b.example/' })).toEqual({
      link_status: null,
      link_checked_at: null,
    });
    expect(linkCheckCleared('press_items', row, { url: null })).toEqual({
      link_status: null,
      link_checked_at: null,
    });
    expect(linkCheckCleared('press_items', row, { url: 'https://a.example/x' })).toEqual({});
    expect(linkCheckCleared('press_items', row, { title: 'New title' })).toEqual({});
    expect(linkCheckCleared('faqs', row, { url: 'https://b.example/' })).toEqual({});
  });
});

// MOD-15-API-06b (P-0855, TRX-629): a story's photos need the couple's photo consent; a job's
// salary and apply method as the CHECKs want them; what an edit clears (Q2, Q5).

describe('collectionIssues: stories and careers (P-0855)', () => {
  test("a story's photos need the photos scope, on the row as it would be saved", () => {
    expect(
      collectionIssues(
        'stories',
        { photo_ids: [M1], consent_scopes: ['text'] },
        { photo_ids: [M1] },
      ),
    ).toEqual([expect.objectContaining({ path: 'photo_ids', reason: 'photo_scope' })]);
    expect(
      collectionIssues('stories', { photo_ids: [M1] }, { photo_ids: [M1] }).map((i) => i.reason),
    ).toEqual(['photo_scope']);
    expect(
      collectionIssues(
        'stories',
        { photo_ids: [M1], consent_scopes: ['text', 'photos'] },
        { photo_ids: [M1] },
      ),
    ).toEqual([]);
    expect(collectionIssues('stories', { photo_ids: [] }, {})).toEqual([]);
  });

  test("a job's salary range and terms, and an external apply method's URL", () => {
    const reasons = (merged: Record<string, unknown>) =>
      collectionIssues('careers_jobs', merged, merged).map((i) => `${i.path}:${i.reason}`);
    const terms = { salary_currency: 'NGN', salary_period: 'month' };
    expect(reasons({ salary_min: 10, salary_max: 20, ...terms })).toEqual([]);
    expect(reasons({ salary_min: 10, salary_max: 10, ...terms })).toEqual([]);
    expect(reasons({ salary_min: 20, salary_max: 10, ...terms })).toEqual([
      'salary_max:salary_range',
    ]);
    expect(reasons({ salary_min: 10, salary_currency: 'NGN' })).toEqual([
      'salary_currency:salary_terms',
    ]);
    expect(reasons({ salary_max: 0, salary_period: 'year' })).toEqual([
      'salary_currency:salary_terms',
    ]);
    expect(reasons({})).toEqual([]);
    expect(reasons({ apply_method: 'external_url', external_url: null })).toEqual([
      'external_url:external_url',
    ]);
    expect(
      reasons({ apply_method: 'external_url', external_url: 'https://jobs.example/1' }),
    ).toEqual([]);
    expect(reasons({ apply_method: 'internal_form' })).toEqual([]);
  });
});

describe('clearedByEdit (P-0854, P-0855)', () => {
  test('press: as linkCheckCleared', () => {
    const row = { url: 'https://a.example/x', link_status: 200 };
    expect(clearedByEdit('press_items', row, { url: 'https://b.example/' })).toEqual({
      link_status: null,
      link_checked_at: null,
    });
    expect(clearedByEdit('press_items', row, { title: 'Same link' })).toEqual({});
  });

  test("Q2: a story's title, body or pull quote changing clears the couple's approval", () => {
    const row = { title: 'How we met', body_md: 'Text', pull_quote: 'Quote', city: 'Lagos' };
    for (const fields of [{ title: 'New' }, { body_md: 'New' }, { pull_quote: null }]) {
      expect(clearedByEdit('stories', row, fields)).toEqual({ approved_text_version: null });
    }
    expect(clearedByEdit('stories', row, { title: 'How we met', city: 'Abuja' })).toEqual({});
    expect(clearedByEdit('stories', row, { tags: ['a'] })).toEqual({});
  });

  test('Q5: any edit of a signed-off investor document clears the sign-off', () => {
    const signed = { finance_signoff_by: M1, title: 'Q4' };
    expect(clearedByEdit('investor_documents', signed, { seo: {} })).toEqual({
      finance_signoff_by: null,
    });
    expect(
      clearedByEdit('investor_documents', { ...signed, finance_signoff_by: null }, { title: 'x' }),
    ).toEqual({});
    expect(clearedByEdit('investor_documents', signed, {})).toEqual({});
  });

  test('other tables keep everything', () => {
    expect(clearedByEdit('faqs', { finance_signoff_by: M1 }, { question: 'Q?' })).toEqual({});
    expect(clearedByEdit('careers_jobs', { title: 'Old' }, { title: 'New' })).toEqual({});
  });
});

describe('categoryToken', () => {
  test('changes with the sort or the active flag, and only with them', () => {
    expect(categoryToken({ sort: 2, is_active: true })).toBe('2-1');
    expect(categoryToken({ sort: 2, is_active: false })).toBe('2-0');
    expect(categoryToken({ sort: 3, is_active: true })).toBe('3-1');
  });
});

describe('mapDatabaseRefusal (P-0854)', () => {
  test('a second featured article is a duplicate with its own detail', () => {
    expect(
      mapDatabaseRefusal({
        code: '23505',
        message: 'duplicate key value violates unique constraint "uq_journal_featured"',
      }),
    ).toEqual({ code: 'duplicate', detail: 'Another journal article is featured.' });
    expect(
      mapDatabaseRefusal({ code: '23505', message: 'duplicate key value violates "x_key"' }),
    ).toEqual({ code: 'duplicate', detail: 'Already in use for this locale.' });
  });

  test('a reference to a missing row is a validation refusal, found through the cause', () => {
    expect(
      mapDatabaseRefusal({ message: 'query failed', cause: { code: '23503', message: 'fk' } }),
    ).toEqual({ code: 'validation', detail: 'A referenced item does not exist.' });
  });
});
