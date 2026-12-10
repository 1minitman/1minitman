import { describe, expect, test } from 'bun:test';
import {
  ANNOUNCEMENT_FIELDS,
  ANNOUNCEMENT_KEYS,
  announcementPatchKind,
  announcementProblem,
  BadAnnouncementCursorError,
  decodeAnnouncementCursor,
  encodeAnnouncementCursor,
  isEveryone,
  lockedFields,
} from './announcements';

// MOD-11-API-05c (GAP-MOD11-41 to -48): the announcement rules that need no database.

const id = '0190a0b0-0000-7000-8000-000000000001';

describe('the field lists', () => {
  test('every editable column, and the keys publishing checks', () => {
    expect(ANNOUNCEMENT_FIELDS).toHaveLength(10);
    expect(ANNOUNCEMENT_KEYS).toEqual(['title_key', 'body_key', 'cta_label_key']);
  });
});

describe('isEveryone (rule 18)', () => {
  test('only {} is every member', () => {
    expect(isEveryone({})).toBe(true);
    expect(isEveryone({ countries: ['NG'] })).toBe(false);
  });
});

describe('announcementPatchKind (GAP-MOD11-42)', () => {
  test('fields, a status on its own, or neither', () => {
    expect(announcementPatchKind({})).toBe('empty');
    expect(announcementPatchKind({ priority: 1 })).toBe('fields');
    expect(announcementPatchKind({ status: 'published' })).toBe('publish');
    expect(announcementPatchKind({ status: 'archived' })).toBe('end');
    expect(announcementPatchKind({ status: 'published', ends_at: null })).toBe('mixed');
  });
});

describe('lockedFields (GAP-MOD11-43)', () => {
  test('a published announcement takes only its end, priority and dismissible', () => {
    expect(lockedFields(['ends_at', 'priority', 'dismissible'])).toEqual([]);
    expect(lockedFields(['priority', 'title_key', 'audience'])).toEqual(['title_key', 'audience']);
  });
});

describe('announcementProblem', () => {
  const row = {
    cta_label_key: null,
    cta_deep_link: null,
    starts_at: '2026-12-20T08:00:00Z',
    ends_at: null,
  };
  test('a row the table accepts', () => {
    expect(announcementProblem(row)).toBeNull();
    expect(
      announcementProblem({
        ...row,
        cta_label_key: 'announce.cta',
        cta_deep_link: 'discover',
        ends_at: '2026-12-21T08:00:00Z',
      }),
    ).toBeNull();
  });
  test('an unpaired CTA and an end not after the start', () => {
    expect(announcementProblem({ ...row, cta_label_key: 'announce.cta' })?.path).toBe(
      'cta_deep_link',
    );
    expect(announcementProblem({ ...row, ends_at: row.starts_at })?.path).toBe('ends_at');
  });
});

describe('the list cursor', () => {
  test('round trips an id', () => {
    expect(decodeAnnouncementCursor(encodeAnnouncementCursor(id))).toBe(id);
  });
  test('refuses another list, a bad id and junk', () => {
    const other = Buffer.from(JSON.stringify({ l: 'broadcasts', v: [id] })).toString('base64url');
    const badId = Buffer.from(JSON.stringify({ l: 'announcements', v: ['x'] })).toString(
      'base64url',
    );
    for (const cursor of [other, badId, 'not json']) {
      expect(() => decodeAnnouncementCursor(cursor)).toThrow(BadAnnouncementCursorError);
    }
  });
});
