import { describe, expect, test } from 'vitest';
import {
  failing,
  hasSecret,
  healthText,
  latencyText,
  notConnected,
  percentText,
  reasonError,
  requestKind,
  secretText,
  settingLines,
  vendorName,
  vendorWhat,
  type Vendor,
} from './vendors';

const vendor = (change: Partial<Vendor> = {}): Vendor => ({
  vendor: 'termii',
  settings: { sender_id: 'TestCo', failover_after: 2 },
  secret_version: 'v3',
  secret_last4: '7f2a',
  last_rotated_at: '2026-09-02T10:00:00.000Z',
  rotation_due_at: null,
  webhook_url: null,
  approval_id: null,
  updated_by: null,
  updated_at: '2026-09-02T10:00:00.000Z',
  health: {
    status: 'ok',
    last_checked_at: '2026-12-10T21:14:00.000Z',
    latency_ms: 1_800,
    checks_24h: 288,
    ok_rate_24h: 0.996,
  },
  ...change,
});

describe('names (GAP-MOD02-74)', () => {
  test('every vendor has a name and a line', () => {
    expect(vendorName('liveness')).toBe('AWS Rekognition Face Liveness');
    expect(vendorWhat('termii')).toBe('Text message codes (first choice)');
  });
});

describe('health (GAP-MOD02-75, -76, -80)', () => {
  test('numbers', () => {
    expect(percentText(0.996)).toBe('99.6%');
    expect(percentText(1)).toBe('100%');
    expect(latencyText(1_800)).toBe('1.8 s');
    expect(latencyText(640)).toBe('640 ms');
  });

  test('the line: state, the 24-hour rate and the latency, as far as known', () => {
    expect(healthText(vendor())).toBe('Healthy · 99.6% OK in 24 h · 1.8 s');
    const bad = vendor({
      health: { ...vendor().health, status: 'failing', ok_rate_24h: 0.38, latency_ms: null },
    });
    expect(healthText(bad)).toBe('Failing · 38% OK in 24 h');
    const fresh = vendor({ health: { ...vendor().health, ok_rate_24h: null } });
    expect(healthText(fresh)).toBe('Healthy · 1.8 s');
    const unwatched = vendor({ health: { ...vendor().health, status: 'not_monitored' } });
    expect(healthText(unwatched)).toBe('Not monitored yet');
    expect(healthText(vendor({ vendor: 'carrier' }))).toBe('Not connected at launch');
    expect(notConnected('carrier')).toBe(true);
    expect(notConnected('twilio')).toBe(false);
  });

  test('failing vendors, never the one not connected', () => {
    const bad = { ...vendor().health, status: 'failing' as const };
    const rows = [
      vendor(),
      vendor({ vendor: 'resend', health: bad }),
      vendor({ vendor: 'carrier', health: bad }),
    ];
    expect(failing(rows).map((row) => row.vendor)).toEqual(['resend']);
  });
});

describe('settings and secret (GAP-MOD02-77 to -79)', () => {
  test('settings A to Z as text', () => {
    expect(
      settingLines({ zone: 'eu-west-1', list: ['a', 'b'], on: true, none: null, n: 2 }),
    ).toEqual([
      { key: 'list', value: '["a","b"]' },
      { key: 'n', value: '2' },
      { key: 'none', value: '—' },
      { key: 'on', value: 'true' },
      { key: 'zone', value: 'eu-west-1' },
    ]);
  });

  test('the secret by version, last four and dates; never a name', () => {
    expect(secretText(vendor())).toMatch(/^Secret · version v3 · ends 7f2a · rotated /);
    expect(secretText(vendor({ rotation_due_at: '2026-12-20T00:00:00.000Z' }))).toMatch(
      / · rotation due /,
    );
    expect(secretText(vendor({ secret_last4: null, last_rotated_at: null }))).toBe(
      'Secret · version v3',
    );
    expect(secretText(vendor({ secret_version: null }))).toBe('No secret stored');
    expect(hasSecret(vendor())).toBe(true);
    expect(hasSecret(vendor({ secret_version: null }))).toBe(false);
  });
});

describe('requests', () => {
  test('a reason of 5 to 2,000 characters', () => {
    expect(reasonError(' shrt ')).toBe('admin.vendors.error_reason');
    expect(reasonError('Quarterly rotation.')).toBeNull();
    expect(reasonError('x'.repeat(2_001))).toBe('admin.vendors.error_reason');
  });
  test('what a waiting request asks for', () => {
    expect(requestKind('config.vendor.rotate')).toBe('Secret rotation');
    expect(requestKind('config.vendor.update')).toBe('Settings change');
  });
});
