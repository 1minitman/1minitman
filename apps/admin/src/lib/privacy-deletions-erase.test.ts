import { describe, expect, it } from 'vitest';
import { eraseNowBody, eraseNowOf } from './privacy-deletions';

// "Erase now" (P-1445, TRX-1220): which rows offer it, and what is sent.
describe('eraseNowOf', () => {
  it('offers it on scheduled and failed rows, disabled under a hold', () => {
    expect(eraseNowOf({ status: 'scheduled', has_legal_hold: false })).toBe('offer');
    expect(eraseNowOf({ status: 'failed', has_legal_hold: false })).toBe('offer');
    expect(eraseNowOf({ status: 'scheduled', has_legal_hold: true })).toBe('held');
    expect(eraseNowOf({ status: 'failed', has_legal_hold: true })).toBe('held');
  });

  it('never on an executed or cancelled row', () => {
    for (const has_legal_hold of [false, true]) {
      expect(eraseNowOf({ status: 'executed', has_legal_hold })).toBeNull();
      expect(eraseNowOf({ status: 'cancelled', has_legal_hold })).toBeNull();
    }
  });
});

describe('eraseNowBody', () => {
  it('sends the trimmed reason, and the approver only when named', () => {
    expect(eraseNowBody('  why  ')).toEqual({ reason: 'why' });
    expect(eraseNowBody('why', '')).toEqual({ reason: 'why' });
    expect(eraseNowBody('why', 'a1')).toEqual({ reason: 'why', approver_id: 'a1' });
  });
});
