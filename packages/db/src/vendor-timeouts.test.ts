import { describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase } from './client';
import { databaseReady } from './test-env';
import { type Tx, withAdminTx } from './transactions';
import {
  readVendorTimeout,
  readVendorTimeoutSql,
  VENDOR_TIMEOUTS,
  type VendorTimeoutKey,
  vendorTimeoutFrom,
} from './vendor-timeouts';

// P-1005 (TRX-781): a vendor timeout key's value is used when it is a whole number in the key's
// bounds; anything else falls back to the coded value (not clamped to a bound). The database case
// sets the key inside a transaction that is rolled back, so the database keeps its seeded values.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

class Rollback extends Error {}

/** Runs `fn` with `key` set to `value` (JSON text), then rolls everything back. */
const withKey = async (key: string, value: string, fn: (tx: Tx) => Promise<void>) => {
  const owner = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
  try {
    await withAdminTx(owner, async (tx) => {
      await tx.execute(
        sql`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`,
      );
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  } finally {
    await owner.close();
  }
};

describe('vendorTimeoutFrom (P-1005)', () => {
  test('a whole number within the bounds is used, the bounds included', () => {
    expect(vendorTimeoutFrom('vendors.pwned.timeout_ms', 4500)).toBe(4500);
    expect(vendorTimeoutFrom('vendors.pwned.timeout_ms', 500)).toBe(500);
    expect(vendorTimeoutFrom('vendors.pwned.timeout_ms', 30000)).toBe(30000);
  });

  test('out of bounds, a fraction, a string or null falls back to the coded value', () => {
    for (const bad of [499, 30001, 0, -1, 2500.5, '2500', null, undefined, Number.NaN]) {
      expect(vendorTimeoutFrom('vendors.pwned.timeout_ms', bad)).toBe(3000);
    }
    expect(vendorTimeoutFrom('vendors.r2.digest_timeout_ms', 4999)).toBe(60000);
  });

  test('every fallback lies within its key bounds', () => {
    for (const [key, rule] of Object.entries(VENDOR_TIMEOUTS)) {
      expect(rule.min).toBeLessThanOrEqual(rule.fallback);
      expect(rule.fallback).toBeLessThanOrEqual(rule.max);
      expect(vendorTimeoutFrom(key as VendorTimeoutKey, rule.fallback)).toBe(rule.fallback);
    }
  });
});

describe.skipIf(!ready)('readVendorTimeout (P-1005)', () => {
  test('a set value in bounds is read; out of bounds or not a number falls back', async () => {
    await withKey('vendors.twilio.timeout_ms', '7000', async (tx) => {
      expect(await readVendorTimeout(tx, 'vendors.twilio.timeout_ms')).toBe(7000);
    });
    for (const bad of ['100', '30001', '7000.5', '"7000"', 'null']) {
      await withKey('vendors.twilio.timeout_ms', bad, async (tx) => {
        expect(await readVendorTimeout(tx, 'vendors.twilio.timeout_ms')).toBe(10000);
      });
    }
  });

  test('the postgres.js reader (the worker) reads the same way', async () => {
    const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
    try {
      await owner
        .begin(async (tx) => {
          await tx`UPDATE remote_config SET value = ${'9000'}::text::jsonb
                    WHERE key = 'vendors.r2.timeout_ms'`;
          expect(await readVendorTimeoutSql(tx, 'vendors.r2.timeout_ms')).toBe(9000);
          await tx`UPDATE remote_config SET value = ${'500'}::text::jsonb
                    WHERE key = 'vendors.r2.timeout_ms'`;
          expect(await readVendorTimeoutSql(tx, 'vendors.r2.timeout_ms')).toBe(5000);
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
    } finally {
      await owner.end();
    }
  });

  test('every key reads its seed', async () => {
    const owner = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    try {
      await withAdminTx(owner, async (tx) => {
        for (const [key, rule] of Object.entries(VENDOR_TIMEOUTS)) {
          expect(await readVendorTimeout(tx, key as VendorTimeoutKey)).toBe(rule.fallback);
        }
      });
    } finally {
      await owner.close();
    }
  });
});
