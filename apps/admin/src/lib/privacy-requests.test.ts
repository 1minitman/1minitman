import { describe, expect, it } from 'vitest';
import {
  REQUEST_DUE_SOON_MS,
  requestKindLabel,
  requestSla,
  requestSourceLabel,
  requestStatusBadge,
  requestsQueryOf,
} from './privacy-requests';

// A36 Requests (P-1451, TRX-1226): the register's pure helpers.
const ID = '0191a2b3-c4d5-7e6f-8a9b-c0c0c0c0c0c2';

describe('requestsQueryOf', () => {
  it('sends the URL filters, the member from the page (lower case) and the cursor', () => {
    expect(
      requestsQueryOf(
        {
          tab: 'requests',
          request_status: 'open',
          request_kind: 'erase_account',
          request_source: 'web_form',
          request_overdue: true,
        },
        ` ${ID.toUpperCase()} `,
        'c1',
      ),
    ).toEqual({
      status: 'open',
      kind: 'erase_account',
      source: 'web_form',
      overdue: 'true',
      user_id: ID,
      cursor: 'c1',
    });
    expect(requestsQueryOf({ tab: 'requests' }, undefined, undefined)).toEqual({});
  });
});

describe('labels', () => {
  it('words every kind, source and status', () => {
    expect(requestKindLabel('restrict_processing')).toBe('Restrict processing');
    expect(requestKindLabel('erase_sensitive')).toBe('Erase sensitive data');
    expect(requestSourceLabel('admin')).toBe('Logged by staff');
    expect(requestStatusBadge('completed')).toEqual({
      tone: 'success',
      form: 'outline',
      label: 'Completed',
    });
    expect(requestStatusBadge('withdrawn')).toMatchObject({ tone: 'neutral', form: 'soft' });
  });
});

describe('requestSla', () => {
  it('days once two or more away, else hours and minutes', () => {
    expect(requestSla('on-track', 12 * 24 * 60 + 5)).toBe('12 days left');
    expect(requestSla('overdue', 3 * 24 * 60)).toBe('Overdue by 3 days');
    expect(requestSla('due-soon', 20 * 60 + 5)).toBe('Due in 20 h 5 min');
    expect(requestSla('overdue', 45)).toBe('Overdue by 45 min');
    expect(requestSla('on-track', 30 * 60)).toBe('30 h 0 min left');
  });

  it('warns for the last three days', () => {
    expect(REQUEST_DUE_SOON_MS).toBe(3 * 24 * 60 * 60 * 1000);
  });
});
