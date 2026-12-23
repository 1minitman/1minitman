import { describe, expect, it } from 'vitest';
import {
  NOTE_MAX,
  canExplain,
  canReplay,
  driftChanges,
  noteOk,
  webhookQuery,
  webhookSearch,
  webhookTone,
} from './billing-ops';

// A19's operations (P-0911): which webhook may be replayed, which difference explained, the
// filters a URL may carry, and what a drift row shows as changed.

describe('A19 operations', () => {
  it('offers replay only for a failed, signed event', () => {
    expect(canReplay({ status: 'failed', signature_valid: true })).toBe(true);
    expect(canReplay({ status: 'failed', signature_valid: false })).toBe(false);
    for (const status of ['received', 'processing', 'processed', 'ignored']) {
      expect(canReplay({ status, signature_valid: true })).toBe(false);
    }
  });

  it('marks only an open difference explained', () => {
    expect(canExplain({ status: 'open' })).toBe(true);
    expect(canExplain({ status: 'explained' })).toBe(false);
    expect(canExplain({ status: 'resolved' })).toBe(false);
  });

  it('takes a note of 1 to 2,000 characters, trimmed', () => {
    expect(noteOk('')).toBe(false);
    expect(noteOk('   ')).toBe(false);
    expect(noteOk('x')).toBe(true);
    expect(noteOk('x'.repeat(NOTE_MAX))).toBe(true);
    expect(noteOk('x'.repeat(NOTE_MAX + 1))).toBe(false);
    expect(noteOk(`  ${'x'.repeat(NOTE_MAX)}  `)).toBe(true);
  });

  it('keeps only the filters the API knows', () => {
    expect(webhookSearch({ provider: 'flutterwave', status: 'failed', oldest: 'true' })).toEqual({
      provider: 'flutterwave',
      status: 'failed',
      oldest: true,
    });
    expect(webhookSearch({ provider: 'stripe', status: 'done', oldest: 'yes' })).toEqual({});
    expect(webhookSearch({})).toEqual({});
  });

  it('asks for the newest first unless told otherwise', () => {
    expect(webhookQuery({})).toEqual({ sort: 'received_at:desc', limit: 50 });
    expect(webhookQuery({ oldest: true, provider: 'revenuecat' }, 'c1')).toEqual({
      provider: 'revenuecat',
      sort: 'received_at:asc',
      limit: 50,
      cursor: 'c1',
    });
    expect(webhookQuery({ status: 'failed' })).toEqual({
      status: 'failed',
      sort: 'received_at:desc',
      limit: 50,
    });
  });

  it('says which of role and plan drifted', () => {
    const base = { user_id: 'u', cached_plan: null, computed_plan: null };
    expect(driftChanges({ ...base, cached_role: 'basic', computed_role: 'premium' })).toEqual({
      role: true,
      plan: false,
    });
    expect(
      driftChanges({
        user_id: 'u',
        cached_role: 'premium',
        computed_role: 'premium',
        cached_plan: 'premium',
        computed_plan: null,
      }),
    ).toEqual({ role: false, plan: true });
  });

  it('tones a status for its badge', () => {
    expect(webhookTone('processed')).toBe('success');
    expect(webhookTone('failed')).toBe('error');
    expect(webhookTone('ignored')).toBe('neutral');
    expect(webhookTone('received')).toBe('warning');
    expect(webhookTone('processing')).toBe('warning');
  });
});
