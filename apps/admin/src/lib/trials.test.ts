import { describe, expect, it } from 'vitest';
import { isUuid, TRIAL_PAGE_SIZE, trialQuery, trialSearch, trialStatus } from './trials';

// P-1226 (TRX-1000): A21's trials list: the member filter read from the URL, the query the API
// takes, and each trial's status in words.

const MEMBER = '0191a2b3-c4d5-7e6f-8a9b-000000000001';
const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const trial = (over: Record<string, string | null> = {}) => ({
  converted_at: null,
  cancelled_at: null,
  ends_at: '2026-12-31T12:00:00.000Z',
  ...over,
});

describe('A21 trials (P-1226)', () => {
  it('keeps a member id only when it is a UUID', () => {
    expect(trialSearch({ user_id: MEMBER })).toEqual({ user_id: MEMBER });
    expect(trialSearch({ user_id: 'not-an-id' })).toEqual({});
    expect(trialSearch({ user_id: 7, other: 'x' })).toEqual({});
    expect(trialSearch({})).toEqual({});
    expect(isUuid(` ${MEMBER} `)).toBe(true);
    expect(isUuid('0191a2b3')).toBe(false);
  });

  it('asks newest first, a page at a time, for the member when set', () => {
    expect(trialQuery({})).toEqual({ sort: 'started_at:desc', limit: TRIAL_PAGE_SIZE });
    expect(trialQuery({ user_id: MEMBER }, 'c1')).toEqual({
      sort: 'started_at:desc',
      limit: TRIAL_PAGE_SIZE,
      user_id: MEMBER,
      cursor: 'c1',
    });
  });

  it('says where a trial stands', () => {
    expect(trialStatus(trial(), NOW)).toBe('active');
    expect(trialStatus(trial({ ends_at: '2026-12-29T11:59:59.000Z' }), NOW)).toBe('ended');
    expect(trialStatus(trial({ ends_at: '2026-12-29T12:00:00.000Z' }), NOW)).toBe('ended');
    expect(trialStatus(trial({ cancelled_at: '2026-12-28T10:00:00.000Z' }), NOW)).toBe('cancelled');
    expect(trialStatus(trial({ converted_at: '2026-12-28T10:00:00.000Z' }), NOW)).toBe('converted');
  });
});
