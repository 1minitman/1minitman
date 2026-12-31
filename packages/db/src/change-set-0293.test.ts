import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';
import { VENDOR_TIMEOUTS } from './vendor-timeouts';

// Proves migration 0293_vendor_timeout_keys.sql (P-1005, TRX-781): every vendor call timeout is a
// server-only, bounded key in group `vendors`, seeded at the value the code used as a constant, and
// `vendors.r2.timeout_ms` (0281) has moved to group `vendors`.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const expected = [
  { key: 'vendors.aws.timeout_ms', value: 5000, min: 500, max: 30000 },
  { key: 'vendors.default.timeout_ms', value: 10000, min: 500, max: 30000 },
  { key: 'vendors.flutterwave.timeout_ms', value: 10000, min: 500, max: 30000 },
  { key: 'vendors.oauth_jwks.timeout_ms', value: 2000, min: 500, max: 30000 },
  { key: 'vendors.pwned.timeout_ms', value: 3000, min: 500, max: 30000 },
  { key: 'vendors.r2.digest_timeout_ms', value: 60000, min: 5000, max: 300000 },
  { key: 'vendors.r2.timeout_ms', value: 5000, min: 1000, max: 30000 },
  { key: 'vendors.revenuecat.timeout_ms', value: 5000, min: 500, max: 30000 },
  { key: 'vendors.twilio.timeout_ms', value: 10000, min: 500, max: 30000 },
];

describe.skipIf(!ready)('0293 · vendor timeout keys (P-1005)', () => {
  test('the eight new keys and vendors.r2.timeout_ms: int ms, bounded, group vendors, not public', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key
        FROM remote_config
       WHERE key IN ${owner(expected.map((e) => e.key))}
       ORDER BY key COLLATE "C"`;
    expect([...rows]).toEqual(
      expected.map((e) => ({
        key: e.key,
        value: e.value,
        value_type: 'int',
        is_public: false,
        min: e.min,
        max: e.max,
        unit: 'ms',
        group_key: 'vendors',
      })),
    );
  });

  test('the seeds and bounds equal the coded fallbacks in VENDOR_TIMEOUTS', () => {
    expect(
      Object.fromEntries(
        expected.map((e) => [e.key, { fallback: e.value, min: e.min, max: e.max }]),
      ),
    ).toEqual(
      // Keys a later migration seeds (0364's IndexFaces timeout) are proved by their own test.
      Object.fromEntries(
        Object.entries(VENDOR_TIMEOUTS).filter(([key]) => expected.some((e) => e.key === key)),
      ),
    );
    expect(Object.keys(VENDOR_TIMEOUTS)).toHaveLength(expected.length + 1);
  });
});
