import { describe, expect, it } from 'vitest';
import {
  actionsFor,
  groupQuery,
  groupSearch,
  groupTab,
  isGroupFiltered,
  needsConfirmTick,
  ownerTier,
  reasonOk,
  renameShown,
} from './groups';

// A18's list (MOD-12-ADM-01, P-0887): the URL's search, the API query, and the actions each status
// offers; rename stays disabled (GAP-MOD12-51) and removing asks for a tick.

describe('groupSearch and groupQuery', () => {
  it('keeps what the API reads, drops the rest; "Waiting for review" is the tab by default', () => {
    expect(
      groupSearch({
        status: 'paused',
        city_id: '17',
        join_rule: 'ask',
        has_reports: 'true',
        q: '  Book club  ',
        extra: 'x',
      }),
    ).toEqual({
      status: 'paused',
      city_id: 17,
      join_rule: 'ask',
      has_reports: true,
      q: 'Book club',
    });
    expect(groupSearch({ status: 'pending_review' })).toEqual({});
    expect(
      groupSearch({
        status: 'deleted',
        city_id: '-3',
        join_rule: 'open',
        has_reports: 'no',
        q: ' ',
      }),
    ).toEqual({});
    expect(groupSearch({ q: 'x'.repeat(60) }).q).toHaveLength(40);
    expect(groupTab({})).toBe('pending_review');
    expect(groupTab({ status: 'removed' })).toBe('removed');
  });

  it('the API query: always a status; the filters only when set; the cursor', () => {
    expect(groupQuery({})).toEqual({ status: 'pending_review' });
    expect(
      groupQuery(
        { status: 'active', city_id: 4, join_rule: 'invite', has_reports: true, q: 'a' },
        'c1',
      ),
    ).toEqual({
      status: 'active',
      city_id: 4,
      join_rule: 'invite',
      has_reports: 'true',
      q: 'a',
      cursor: 'c1',
    });
    expect(isGroupFiltered({ status: 'paused' })).toBe(false);
    expect(isGroupFiltered({ has_reports: true })).toBe(true);
  });
});

describe('actionsFor', () => {
  it('approve waiting groups; pause active ones; resume paused ones; remove any not removed', () => {
    expect(actionsFor({ status: 'pending_review' }, false)).toEqual(['approve', 'remove']);
    expect(actionsFor({ status: 'active' }, false)).toEqual(['pause', 'remove']);
    expect(actionsFor({ status: 'paused' }, false)).toEqual(['resume', 'remove']);
    expect(actionsFor({ status: 'removed' }, false)).toEqual([]);
    expect(actionsFor({ status: 'deleted' }, true)).toEqual([]);
  });

  it('keep and dismiss reports only while the list shows groups with reports', () => {
    expect(actionsFor({ status: 'active' }, true)).toEqual(['pause', 'dismiss-reports', 'remove']);
    expect(actionsFor({ status: 'removed' }, true)).toEqual([]);
  });

  it('rename is shown (disabled) on a group waiting or active; remove needs the tick', () => {
    expect(
      ['pending_review', 'active', 'paused', 'removed'].map((status) =>
        renameShown({ status: status as never }),
      ),
    ).toEqual([true, true, false, false]);
    expect(needsConfirmTick('remove')).toBe(true);
    expect(needsConfirmTick('pause')).toBe(false);
  });
});

describe('ownerTier and reasonOk', () => {
  it('the tier ring by member role', () => {
    expect(['SUPER', 'CLASSIC', 'ACTIVE', 'BASIC', 'PENDING_REVIEW'].map(ownerTier)).toEqual([
      'gold',
      'premium',
      'black-badge',
      'basic',
      'basic',
    ]);
  });

  it('a reason of 5 to 2,000 characters, trimmed', () => {
    expect(reasonOk('    ')).toBe(false);
    expect(reasonOk('abcd')).toBe(false);
    expect(reasonOk('  abcde  ')).toBe(true);
    expect(reasonOk('x'.repeat(2001))).toBe(false);
  });
});
