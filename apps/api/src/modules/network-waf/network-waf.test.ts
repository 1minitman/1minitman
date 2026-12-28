import { describe, expect, test } from 'bun:test';
import type { AdminNetworkWaf } from '@1minitman/contracts';
import {
  createWafReads,
  PLACEHOLDER_WAF_SNAPSHOT,
  placeholderWafReader,
  redisWafStatusCache,
  WAF_FRESH_MS,
  WAF_STATUS_KEY,
  WafUnavailableError,
  wafReaderFromProcess,
  type WafStore,
} from './index';
import { fakeWafReader, memoryWafStatusCache } from './waf-fake.test-support';

// The WAF page's read path without a database (MOD-17-API-06, P-1120; rule 18): the minute's
// stored status, the 3 s bound, and a Redis that cannot answer.

const SYNC: AdminNetworkWaf['sync'] = {
  state: 'in_sync',
  drift_count: 0,
  last_synced_at: null,
  api_only_count: 0,
  entries: [],
};
const store: WafStore = { events24h: async () => [], sync: async () => SYNC };
const at = new Date('2026-12-27T12:00:00.000Z');
const warnings: string[] = [];
const logger = { warn: (message: string) => void warnings.push(message) };

describe('the WAF read path (P-1120)', () => {
  test('a stored status younger than a minute is used without asking Cloudflare', async () => {
    const reader = fakeWafReader();
    const fetched = new Date(at.getTime() - WAF_FRESH_MS + 1000).toISOString();
    const cache = memoryWafStatusCache({ fetched_at: fetched, snapshot: reader.snapshot });
    const reads = createWafReads({ store, cache, reader, now: () => at });
    expect(await reads.status()).toMatchObject({ status: 'live', checked_at: fetched });
    expect(reader.calls).toEqual([]);
  });

  test('Cloudflare slower than the bound: the last known status, and the read is aborted', async () => {
    const reader = fakeWafReader();
    reader.hang = true;
    const reads = createWafReads({
      store,
      cache: memoryWafStatusCache(),
      reader,
      timeoutMs: 20,
      logger,
    });
    expect(await reads.status()).toMatchObject({ status: 'unknown', checked_at: null });
    expect(warnings).toContain('waf status unavailable');
  });

  test('a Redis that cannot answer reads as nothing stored, and a failed store is only logged', async () => {
    const cache = memoryWafStatusCache();
    cache.broken = true;
    const reads = createWafReads({ store, cache, reader: fakeWafReader(), now: () => at, logger });
    expect(await reads.status()).toMatchObject({ status: 'live', checked_at: at.toISOString() });
    expect(warnings).toContain('waf status cache unreadable');
    expect(warnings).toContain('waf status not stored');
  });

  test('without a status store (no Redis), Cloudflare is asked on each read and the page still answers', async () => {
    const reader = fakeWafReader();
    const reads = createWafReads({ store, reader, now: () => at });
    expect(await reads.status()).toMatchObject({ status: 'live', checked_at: at.toISOString() });
    reader.unreachable = true;
    expect(await reads.status()).toMatchObject({ status: 'unknown', checked_at: null });
    expect(reader.calls).toEqual(['wafStatus', 'wafStatus']);
  });

  test('the status in Redis: edge:waf:status, read back as written; anything else is nothing', async () => {
    const values = new Map<string, string>();
    const redis = {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string) => {
        values.set(key, value);
        return 'OK' as const;
      },
    };
    const cache = redisWafStatusCache(redis as never, 100);
    expect(await cache.get()).toBeNull();
    const value = { fetched_at: at.toISOString(), snapshot: PLACEHOLDER_WAF_SNAPSHOT };
    await cache.set(value);
    expect(WAF_STATUS_KEY).toBe('edge:waf:status');
    expect(await cache.get()).toEqual(value);
    values.set(WAF_STATUS_KEY, 'not json');
    expect(await cache.get()).toBeNull();
    values.set(WAF_STATUS_KEY, JSON.stringify({ snapshot: {} }));
    expect(await cache.get()).toBeNull();
  });

  test('the placeholder: not configured in production, a free-plan snapshot elsewhere', async () => {
    await expect(placeholderWafReader('production').wafStatus()).rejects.toBeInstanceOf(
      WafUnavailableError,
    );
    expect(await wafReaderFromProcess('staging').wafStatus()).toEqual(PLACEHOLDER_WAF_SNAPSHOT);
    expect(new WafUnavailableError('timeout').message).toBe(
      'Cloudflare WAF status unavailable: timeout',
    );
  });
});
