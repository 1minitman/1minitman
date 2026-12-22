import { describe, expect, test } from 'bun:test';
import {
  categoryToken,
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
