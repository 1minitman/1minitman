import { describe, expect, test } from 'vitest';
import {
  ageText,
  backlog,
  byReceived,
  lastBadSignature,
  oldestWaiting,
  providerName,
  providerWhat,
  signatureText,
  tiles,
  waitingText,
  type ProviderRow,
} from './webhooks';

const NOW = Date.parse('2026-12-10T21:14:00.000Z');
const minutes = (n: number) => new Date(NOW - n * 60_000).toISOString();
const row = (change: Partial<ProviderRow> = {}): ProviderRow => ({
  provider: 'termii',
  received: 10,
  processed: 10,
  failed: 0,
  oldest_unprocessed_at: null,
  last_signature_failure_at: null,
  ...change,
});

describe('webhook health', () => {
  test('names (GAP-MOD02-85)', () => {
    expect(providerName('app_store')).toBe('App Store');
    expect(providerWhat('revenuecat')).toBe('Store subscriptions');
  });

  test('busiest first, ties by name', () => {
    const rows = [
      row({ provider: 'twilio', received: 5 }),
      row({ provider: 'resend', received: 9 }),
      row({ provider: 'daily', received: 5 }),
    ];
    expect(byReceived(rows).map((r) => r.provider)).toEqual(['resend', 'daily', 'twilio']);
  });

  test('ages and times (GAP-MOD02-87)', () => {
    expect(ageText(minutes(14), NOW)).toBe('14 min');
    expect(ageText(new Date(NOW + 5_000).toISOString(), NOW)).toBe('1 s');
    expect(waitingText(row(), NOW)).toBe('None waiting');
    expect(waitingText(row({ oldest_unprocessed_at: minutes(14) }), NOW)).toBe('14 min');
    expect(signatureText(row())).toBe('None');
    expect(signatureText(row({ last_signature_failure_at: minutes(60) }))).not.toBe('None');
  });

  test('the oldest waiting and the latest bad signature across providers', () => {
    const rows = [
      row({ oldest_unprocessed_at: minutes(3), last_signature_failure_at: minutes(90) }),
      row({ oldest_unprocessed_at: minutes(14), last_signature_failure_at: minutes(10) }),
      row(),
    ];
    expect(oldestWaiting(rows)).toBe(minutes(14));
    expect(lastBadSignature(rows)).toBe(minutes(10));
    expect(oldestWaiting([row()])).toBeNull();
    expect(lastBadSignature([row()])).toBeNull();
    expect(backlog(rows)).toHaveLength(2);
  });

  test('the four tiles (GAP-MOD02-86)', () => {
    const rows = [
      row({ provider: 'termii', received: 6_120, failed: 2 }),
      row({ provider: 'flutterwave', received: 1_842, failed: 1 }),
      row({ provider: 'resend', received: 10, failed: 1, last_signature_failure_at: minutes(5) }),
      row({ provider: 'revenuecat', received: 0, oldest_unprocessed_at: minutes(14) }),
    ];
    const [received, failed, waiting, signature] = tiles(rows, NOW);
    expect(received?.value).toBe('7,972');
    expect(failed?.value).toBe('4');
    expect(failed?.note).toBe('Termii 2 · Flutterwave 1 · Resend 1');
    expect(waiting?.value).toBe('14 min');
    expect(waiting?.note).toBe('oldest message not yet processed');
    expect(signature?.value).not.toBe('None');
    const quiet = tiles([row()], NOW);
    expect(quiet[1]?.note).toBe('none failed');
    expect(quiet[2]?.value).toBe('None');
    expect(quiet[2]?.note).toBe('all processed');
    expect(quiet[3]?.value).toBe('None');
  });
});
