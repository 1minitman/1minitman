import { describe, expect, test } from 'bun:test';
import { createLogger } from '../../../platform/logger';
import {
  capPayload,
  createSpecQuota,
  QUOTA_BLACK_BADGE_UPSELL,
  QUOTA_PREMIUM_UPSELL,
  quotaState,
  quotaUpsell,
  type QuotaCache,
  type QuotaSnapshot,
  type SpecViewLedger,
} from './spec-quota';

// MOD-07-API-03 (P-0429): `remaining()` over a fake ledger and cache (the PostgreSQL and Redis
// suite is `spec-quota.integration.test.ts`), and the cap payload per role.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const DAY = '2026-12-12';

const ledger = (snapshot: QuotaSnapshot, reads: string[] = []): SpecViewLedger => ({
  read: (memberId, localDay) => {
    reads.push(`${memberId}:${localDay}`);
    return Promise.resolve(snapshot);
  },
  reactedOn: () => Promise.resolve(false),
  spend: () => Promise.reject(new Error('not used')),
  role: () => Promise.reject(new Error('not used')),
});

const cache = (
  cached: QuotaSnapshot | null | Error,
  puts: QuotaSnapshot[] = [],
  putFails = false,
): QuotaCache => ({
  get: () => (cached instanceof Error ? Promise.reject(cached) : Promise.resolve(cached)),
  put: (_m, _d, snapshot) => {
    if (putFails) return Promise.reject(new Error('down'));
    puts.push(snapshot);
    return Promise.resolve();
  },
});

const logger = createLogger('error');

describe('remaining()', () => {
  test('a cached count under the cap answers from Redis alone', async () => {
    const reads: string[] = [];
    const quota = createSpecQuota({
      ledger: ledger({ used: 0, limit: 25 }, reads),
      cache: cache({ used: 7, limit: 25 }),
      logger,
    });
    expect(await quota.remaining(MEMBER, DAY)).toEqual({ used: 7, limit: 25, remaining: 18 });
    expect(reads).toEqual([]);
  });

  test('no limit is answered as such, from the cache', async () => {
    const quota = createSpecQuota({
      ledger: ledger({ used: 0, limit: null }),
      cache: cache({ used: 70, limit: null }),
      logger,
    });
    expect(await quota.remaining(MEMBER, DAY)).toEqual({ used: 70, limit: null, remaining: null });
  });

  test('a miss (or a flush) reads the database and re-seeds Redis', async () => {
    const reads: string[] = [];
    const puts: QuotaSnapshot[] = [];
    const quota = createSpecQuota({
      ledger: ledger({ used: 12, limit: 50 }, reads),
      cache: cache(null, puts),
      logger,
    });
    expect(await quota.remaining(MEMBER, DAY)).toEqual({ used: 12, limit: 50, remaining: 38 });
    expect(reads).toEqual([`${MEMBER}:${DAY}`]);
    expect(puts).toEqual([{ used: 12, limit: 50 }]);
  });

  test('a cached cap is confirmed by the database (verified since: 25 of 50)', async () => {
    const puts: QuotaSnapshot[] = [];
    const quota = createSpecQuota({
      ledger: ledger({ used: 25, limit: 50 }),
      cache: cache({ used: 25, limit: 25 }, puts),
      logger,
    });
    expect(await quota.remaining(MEMBER, DAY)).toEqual({ used: 25, limit: 50, remaining: 25 });
    expect(puts).toEqual([{ used: 25, limit: 50 }]);
  });

  test('Redis erroring falls back to the database and writes nothing to it', async () => {
    const puts: QuotaSnapshot[] = [];
    const quota = createSpecQuota({
      ledger: ledger({ used: 3, limit: 25 }),
      cache: cache(new Error('down'), puts),
      logger,
    });
    expect(await quota.remaining(MEMBER, DAY)).toEqual({ used: 3, limit: 25, remaining: 22 });
    expect(puts).toEqual([]);
  });

  test('a failed re-seed never fails the read', async () => {
    const quota = createSpecQuota({
      ledger: ledger({ used: 3, limit: 25 }),
      cache: cache(null, [], true),
      logger,
    });
    expect(await quota.remaining(MEMBER, DAY)).toEqual({ used: 3, limit: 25, remaining: 22 });
  });

  test('a cap lowered below the count used answers 0 left, never negative', () => {
    expect(quotaState({ used: 40, limit: 25 })).toEqual({ used: 40, limit: 25, remaining: 0 });
  });
});

describe('capPayload()', () => {
  test('Black Badge for unverified roles, Premium for verified Free (rule 11)', () => {
    expect(QUOTA_BLACK_BADGE_UPSELL).toBe('B0');
    expect(QUOTA_PREMIUM_UPSELL).toBe('D15?plan=premium');
    expect(capPayload({ role: 'BASIC', used: 25, limit: 25 })).toEqual({
      upsell: 'B0',
      limit: 25,
      used: 25,
    });
    expect(capPayload({ role: 'PENDING_REVIEW', used: 25, limit: 25 }).upsell).toBe('B0');
    expect(capPayload({ role: 'ACTIVE', used: 50, limit: 50 })).toEqual({
      upsell: 'D15?plan=premium',
      limit: 50,
      used: 50,
    });
    expect(quotaUpsell('ACTIVE')).toBe(QUOTA_PREMIUM_UPSELL);
    const quota = createSpecQuota({
      ledger: ledger({ used: 0, limit: 25 }),
      cache: cache(null),
      logger,
    });
    expect(quota.capPayload).toBe(capPayload);
  });
});
