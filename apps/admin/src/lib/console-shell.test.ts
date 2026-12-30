import { describe, expect, it } from 'vitest';
import {
  approvalsChip,
  bellLabel,
  internalLink,
  isUrgent,
  moveActive,
  noticeLink,
  noticeText,
  relativeTime,
  searchStateAfter,
  searchTerm,
  looksLikeIdentifier,
  searchTypeLabel,
  unreadBadge,
} from './console-shell';
import { ApiError } from './problem';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('relativeTime', () => {
  it('reads as the board does: minutes, hours, one day, days', () => {
    expect(relativeTime(ago(20_000), NOW)).toBe('Just now');
    expect(relativeTime(ago(18 * 60_000), NOW)).toBe('18 min ago');
    expect(relativeTime(ago(5 * 3_600_000 + 1), NOW)).toBe('5 h ago');
    expect(relativeTime(ago(30 * 3_600_000), NOW)).toBe('1 day ago');
    expect(relativeTime(ago(2 * 86_400_000), NOW)).toBe('2 days ago');
  });
  it('treats a time just ahead of this clock as now', () => {
    expect(relativeTime(new Date(NOW + 5_000).toISOString(), NOW)).toBe('Just now');
  });
});

describe('the bell', () => {
  it('marks priority 1 alone as urgent', () => {
    expect([1, 2, 3].map((priority) => isUrgent({ priority }))).toEqual([true, false, false]);
  });
  it('shows the unread count, at most 99+, and nothing at zero', () => {
    expect(unreadBadge(0)).toBeUndefined();
    expect(unreadBadge(5)).toBe('5');
    expect(unreadBadge(99)).toBe('99');
    expect(unreadBadge(140)).toBe('99+');
  });
  it('names the count in its label', () => {
    expect(bellLabel(0)).toBe('Notifications');
    expect(bellLabel(5)).toBe('Notifications, 5 unread');
  });
});

describe('approvalsChip (GAP-MOD00-84)', () => {
  it('hides at zero and shows the whole count, with no cap', () => {
    expect(approvalsChip(0)).toBeUndefined();
    expect(approvalsChip(6)).toBe('6 waiting for you');
    expect(approvalsChip(250)).toBe('250 waiting for you');
  });
});

describe('searchTerm (GAP-MOD00-82)', () => {
  it('trims, and takes 2 to 100 characters', () => {
    expect(searchTerm(' a ')).toEqual({ state: 'short' });
    expect(searchTerm('  ada ')).toEqual({ state: 'ready', q: 'ada' });
    expect(searchTerm('x'.repeat(100))).toEqual({ state: 'ready', q: 'x'.repeat(100) });
    expect(searchTerm('x'.repeat(101))).toEqual({ state: 'long' });
  });
  it('shows a server refusal of the length as its own short or long state (P-1027)', () => {
    const ready = searchTerm('ada');
    const refused = (code: string, path = 'q', status = 422) =>
      new ApiError({ status, reason: 'validation', errors: [{ path, code: code as never }] });
    expect(searchStateAfter(ready, refused('too_short'))).toBe('refused_short');
    expect(searchStateAfter(ready, refused('too_long'))).toBe('refused_long');
    // Anything else stays a failure of a ready term.
    expect(searchStateAfter(ready, refused('invalid_format'))).toBe('ready');
    expect(searchStateAfter(ready, refused('too_short', 'types'))).toBe('ready');
    expect(searchStateAfter(ready, refused('too_short', 'q', 400))).toBe('ready');
    expect(searchStateAfter(ready, new Error('offline'))).toBe('ready');
    expect(searchStateAfter(ready, null)).toBe('ready');
    expect(searchStateAfter(searchTerm('a'), refused('too_long'))).toBe('short');
  });
  it("names a group by the catalogue's label, or by the type itself", () => {
    expect(searchTypeLabel('scan.unknown_type')).toBe('scan.unknown_type');
  });
});

describe('moveActive', () => {
  it('starts at an end and wraps', () => {
    expect(moveActive(-1, 3, 1)).toBe(0);
    expect(moveActive(-1, 3, -1)).toBe(2);
    expect(moveActive(2, 3, 1)).toBe(0);
    expect(moveActive(0, 3, -1)).toBe(2);
    expect(moveActive(0, 0, 1)).toBe(-1);
  });
});

describe('internalLink', () => {
  it('keeps a console path and drops anything that would leave the console', () => {
    expect(internalLink('/access/approvals?tab=waiting')).toBe('/access/approvals?tab=waiting');
    expect(internalLink('/')).toBe('/');
    for (const link of [
      'https://other.example/x',
      '//other.example/x',
      '/\\other.example',
      'javascript:alert(1)',
      'access/audit',
      '',
      null,
      undefined,
    ]) {
      expect(internalLink(link)).toBeUndefined();
    }
  });
});

describe('looksLikeIdentifier (P-0893)', () => {
  it('is an email or a phone, never a nickname or an id suffix', () => {
    expect(looksLikeIdentifier('ada@example.com')).toBe(true);
    expect(looksLikeIdentifier(' +234 803 000 0123 ')).toBe(true);
    expect(looksLikeIdentifier('08030000123')).toBe(true);
    expect(looksLikeIdentifier('ada')).toBe(false);
    expect(looksLikeIdentifier('3f9a1c2e')).toBe(false);
    expect(looksLikeIdentifier('ada@')).toBe(false);
    expect(looksLikeIdentifier('+234')).toBe(false);
    expect(looksLikeIdentifier('12-34')).toBe(false);
  });
});

describe('noticeText and noticeLink (GAP-MOD00-31, P-1316)', () => {
  const failed = {
    type: 'job.failed',
    title: 'retention.purge',
    body: null,
    link: '/platform/jobs',
  };

  it('words a job.failed notice from the catalogue, naming the job', () => {
    expect(noticeText(failed)).toEqual({
      title: 'Background job retention.purge failed',
      body: 'Open Jobs to see its last error.',
    });
  });

  it('shows any other notice as written', () => {
    const other = {
      type: 'approval.requested',
      title: 'Refund approval',
      body: 'Ada asks',
      link: null,
    };
    expect(noticeText(other)).toEqual({ title: 'Refund approval', body: 'Ada asks' });
    expect(noticeLink(other)).toBeUndefined();
    // A type named like an object property is not a worded type.
    expect(noticeText({ ...other, type: 'constructor' }).title).toBe('Refund approval');
  });

  it("follows the notice's own link, and a job.failed notice raised without one opens Jobs", () => {
    expect(noticeLink(failed)).toBe('/platform/jobs');
    expect(noticeLink({ ...failed, link: null })).toBe('/platform/jobs');
    expect(noticeLink({ ...failed, link: '/platform/jobs?x=1' })).toBe('/platform/jobs?x=1');
    // A link that would leave the console is dropped; the type's page stands in.
    expect(noticeLink({ ...failed, link: 'https://other.example' })).toBe('/platform/jobs');
  });
});
