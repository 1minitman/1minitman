import { describe, expect, it } from 'vitest';
import { deletionStatusLabel, deletionsQueryOf, endedAt } from './privacy-deletions';

// A36 Deletions (P-1418, TRX-1193): the tab's pure helpers.
describe('deletionsQueryOf (the API query)', () => {
  it('sends the status filter and the cursor, nothing else', () => {
    expect(deletionsQueryOf({ tab: 'deletions', deletion_status: 'failed' }, 'c1')).toEqual({
      status: 'failed',
      cursor: 'c1',
    });
    expect(deletionsQueryOf({ tab: 'deletions' }, undefined)).toEqual({});
    expect(deletionsQueryOf({ status: 'live', scope_kind: 'user' }, undefined)).toEqual({});
  });
});

describe('deletionStatusLabel', () => {
  it('words every stored status; "executed" covers erased and erasing', () => {
    expect(deletionStatusLabel('scheduled')).toBe('Scheduled');
    expect(deletionStatusLabel('cancelled')).toBe('Cancelled');
    expect(deletionStatusLabel('executed')).toBe('Executed (erased or erasing)');
    expect(deletionStatusLabel('failed')).toBe('Failed');
  });
});

describe('endedAt', () => {
  it('is the execution, else the cancellation, else null', () => {
    expect(endedAt({ executed_at: 'x', cancelled_at: null })).toBe('x');
    expect(endedAt({ executed_at: null, cancelled_at: 'y' })).toBe('y');
    expect(endedAt({ executed_at: null, cancelled_at: null })).toBeNull();
  });
});
