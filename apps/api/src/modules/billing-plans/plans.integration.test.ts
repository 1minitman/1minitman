import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createLogger } from '../../platform/logger';
import { testAppDeps } from '../../platform/observability/test-support';
import { createPlatformConfig, createPostgresConfigSource } from '../platform-config';
import { createPlans, postgresPlansStore } from './index';

// MOD-10-API-01 on PostgreSQL (P-0506; TRX-297): the plans read through the real config reader
// and flag evaluation. The rows this file adds carry `p0506` in their keys and are removed after.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const REAL_ID = `test.p0506.${run}.premium`;
const OFF_ID = `test.p0506.${run}.gold.off`;
const CLOSED_ID = `test.p0506.${run}.premium.closed`;
const FLAG_ON = 'zz.p0506.on';
const FLAG_OFF = 'zz.p0506.off';
const ROW_ON = 'zz_p_plans_on';
const ROW_OFF = 'zz_p_plans_off';
const ROW_PUBLIC_CFG = 'zz_p_plans_cfg_public';
const ROW_PRIVATE_CFG = 'zz_p_plans_cfg_private';
const ROW_BOTH = 'zz_p_plans_both';

/** Reads straight from the database: no cache in front, so a changed value shows at once. */
const noCache = {
  readRemoteConfig: async () => null,
  writeRemoteConfig: async () => {},
  readFlags: async () => null,
  writeFlags: async () => {},
};

describe.skipIf(!memberUrl || !ownerUrl)('the plans read on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const config = createPlatformConfig({
      source: createPostgresConfigSource(database),
      cache: noCache,
      logger: createLogger('error'),
    });
    const plans = createPlans({
      store: postgresPlansStore(database),
      maxAgeSeconds: () => config.remoteConfig.get('plans.cache_max_age_seconds'),
      flagOn: (key) => config.flags.isOn(key, { platform: 'web' }),
    });
    const base = testAppDeps();
    app = createApp({ ...base, surfaces: { ...base.surfaces, plans } });
  });

  afterAll(async () => {
    await owner`DELETE FROM plan_compare_rows
                 WHERE key IN (${ROW_ON}, ${ROW_OFF}, ${ROW_PUBLIC_CFG}, ${ROW_PRIVATE_CFG}, ${ROW_BOTH})`;
    await owner`DELETE FROM feature_flags WHERE key IN (${FLAG_ON}, ${FLAG_OFF})`;
    await owner`DELETE FROM prices WHERE provider_product_id IN (${REAL_ID}, ${OFF_ID}, ${CLOSED_ID})`;
    await owner.end();
    await database.close();
  });

  const get = async (path: string) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    return {
      res,
      body: (await res.json()) as {
        plans: { code: string; prices: Record<string, unknown>[] | null }[];
        compare_rows?: {
          key: string;
          values: Record<string, { copy_key: string | null; value: unknown; unlimited: boolean }>;
        }[];
      },
    };
  };
  const pricesOf = (body: Awaited<ReturnType<typeof get>>['body'], code: string) =>
    body.plans.find((p) => p.code === code)!.prices;

  test('the seed: Free has [], Premium and Gold are null while every store id is a placeholder', async () => {
    for (const path of ['/v1/plans', '/public/v1/plans']) {
      const { body } = await get(path);
      expect(body.plans.map((p) => p.code)).toEqual(['free', 'premium', 'gold']);
      expect(pricesOf(body, 'free')).toEqual([]);
      expect(pricesOf(body, 'premium')).toBeNull();
      expect(pricesOf(body, 'gold')).toBeNull();
      const text = JSON.stringify(body);
      expect(text).not.toContain('TBD:');
      expect(text).not.toContain('provider_product_id');
      expect(text).not.toContain('product_id');
    }
  });

  test('a real store product shows its price; an inactive one does not; the tag follows', async () => {
    const before = (await get('/v1/plans')).res.headers.get('etag');
    await owner`
      INSERT INTO prices (product_id, version, provider, provider_product_id, amount_usd_cents,
                          interval, trial_days)
      SELECT id, 1, 'stripe', ${REAL_ID}, 250, 'month', 3 FROM products WHERE code = 'premium_monthly'`;
    await owner`
      INSERT INTO prices (product_id, version, provider, provider_product_id, amount_usd_cents,
                          interval, trial_days, is_active)
      SELECT id, 1, 'stripe', ${OFF_ID}, 975, 'month', 0, false FROM products WHERE code = 'gold_monthly'`;
    const { res, body } = await get('/v1/plans');
    expect(pricesOf(body, 'premium')).toEqual([
      {
        provider: 'stripe',
        amount_usd_cents: 250,
        currency: 'USD',
        interval: 'month',
        trial_days: 3,
      },
    ]);
    expect(pricesOf(body, 'gold')).toBeNull();
    expect(JSON.stringify(body)).not.toContain(REAL_ID);
    expect(res.headers.get('etag')).not.toBe(before);
    const after = await app.request('/v1/plans', {
      headers: { 'if-none-match': res.headers.get('etag')! },
    });
    expect(after.status).toBe(304);
  });

  test('compare rows: values from the matrix (Free from ACTIVE), copy keys kept, flag-off rows out (public only)', async () => {
    await owner`
      INSERT INTO feature_flags (key, description, enabled, rollout_percent) VALUES
        (${FLAG_ON}, 'P-0506 test flag, on', true, 100),
        (${FLAG_OFF}, 'P-0506 test flag, off', false, 0)`;
    await owner`
      INSERT INTO plan_compare_rows (key, label_key, free_value_key, premium_value_key,
                                     gold_value_key, feature_flag, sort) VALUES
        (${ROW_ON}, 'compare.zz_on', 'compare.zz_on.free', 'compare.zz_on.premium', 'compare.zz_on.gold', ${FLAG_ON}, 900),
        (${ROW_OFF}, 'compare.zz_off', 'compare.zz_off.free', 'compare.zz_off.premium', 'compare.zz_off.gold', ${FLAG_OFF}, 901)`;
    const { body } = await get('/public/v1/plans');
    const keys = body.compare_rows!.map((r) => r.key);
    expect(keys).toContain(ROW_ON);
    expect(keys).not.toContain(ROW_OFF);
    // Seeded rows: no copy keys; values from the matrix, Free from role ACTIVE (owner decision).
    const row = (key: string) => body.compare_rows!.find((r) => r.key === key)!.values;
    expect(row('react_like_somewhat')).toEqual({
      free: { copy_key: null, value: true, unlimited: false },
      premium: { copy_key: null, value: true, unlimited: false },
      gold: { copy_key: null, value: true, unlimited: false },
    });
    expect(row('discovery_specs_per_day')).toEqual({
      free: { copy_key: null, value: 50, unlimited: false },
      premium: { copy_key: null, value: null, unlimited: true },
      gold: { copy_key: null, value: null, unlimited: true },
    });
    expect(row('chat_full')).toEqual({
      free: { copy_key: null, value: false, unlimited: false },
      premium: { copy_key: null, value: true, unlimited: false },
      gold: { copy_key: null, value: true, unlimited: false },
    });
    // A row with copy keys and no source keeps them, with no value.
    expect(row(ROW_ON)).toEqual({
      free: { copy_key: 'compare.zz_on.free', value: null, unlimited: false },
      premium: { copy_key: 'compare.zz_on.premium', value: null, unlimited: false },
      gold: { copy_key: 'compare.zz_on.gold', value: null, unlimited: false },
    });
    // Every seeded row resolves: each cell of the 24 active seeded rows has a value or is unlimited.
    const seeded = body.compare_rows!.filter((r) => !r.key.startsWith('zz_'));
    expect(seeded).toHaveLength(24);
    for (const r of seeded) {
      for (const plan of ['free', 'premium', 'gold']) {
        const cell = r.values[plan]!;
        expect(cell.value !== null || cell.unlimited).toBe(true);
      }
    }
    // Seeded inactive (TRX-103): calls are not listed.
    expect(keys).not.toContain('calls_audio_video');
    const member = await get('/v1/plans');
    expect('compare_rows' in member.body).toBe(false);
  });

  test('a compare row reads only a public remote config key; an internal one reads as unset', async () => {
    // billing.store_manage_url.app_store is public (0113); plans.cache_max_age_seconds is not (0117).
    await owner`
      INSERT INTO plan_compare_rows (key, label_key, remote_config_key, sort) VALUES
        (${ROW_PUBLIC_CFG}, 'compare.zz_cfg_public', 'billing.store_manage_url.app_store', 910),
        (${ROW_PRIVATE_CFG}, 'compare.zz_cfg_private', 'plans.cache_max_age_seconds', 911)`;
    const { body } = await get('/public/v1/plans');
    const row = (key: string) => body.compare_rows!.find((r) => r.key === key)!.values;
    const url = 'https://apps.apple.com/account/subscriptions';
    for (const plan of ['free', 'premium', 'gold'] as const) {
      expect(row(ROW_PUBLIC_CFG)[plan]).toEqual({ copy_key: null, value: url, unlimited: false });
      expect(row(ROW_PRIVATE_CFG)[plan]).toEqual({ copy_key: null, value: null, unlimited: false });
    }
    expect(JSON.stringify(body)).not.toContain('"value":300');
  });

  test('Premium and Gold each read their own role; free reads ACTIVE', async () => {
    const { body } = await get('/public/v1/plans');
    const row = (key: string) => body.compare_rows!.find((r) => r.key === key)!.values;
    // discovery.international: CLASSIC false, SUPER true.
    expect(row('discovery_international')).toEqual({
      free: { copy_key: null, value: false, unlimited: false },
      premium: { copy_key: null, value: false, unlimited: false },
      gold: { copy_key: null, value: true, unlimited: false },
    });
    // chat.open_conversations: ACTIVE 0, CLASSIC 20, SUPER unlimited.
    expect(row('chat_open_conversations')).toEqual({
      free: { copy_key: null, value: 0, unlimited: false },
      premium: { copy_key: null, value: 20, unlimited: false },
      gold: { copy_key: null, value: null, unlimited: true },
    });
  });

  test('a row with both an entitlement key and a config key takes the matrix value', async () => {
    await owner`
      INSERT INTO plan_compare_rows (key, label_key, entitlement_key, remote_config_key, sort)
      VALUES (${ROW_BOTH}, 'compare.zz_both', 'discovery.international',
              'billing.store_manage_url.app_store', 912)`;
    const { body } = await get('/public/v1/plans');
    expect(body.compare_rows!.find((r) => r.key === ROW_BOTH)!.values).toEqual({
      free: { copy_key: null, value: false, unlimited: false },
      premium: { copy_key: null, value: false, unlimited: false },
      gold: { copy_key: null, value: true, unlimited: false },
    });
  });

  test('a closed price (valid_to set) never shows', async () => {
    await owner`
      INSERT INTO prices (product_id, version, provider, provider_product_id, amount_usd_cents,
                          interval, trial_days, valid_from, valid_to)
      SELECT id, 2, 'stripe', ${CLOSED_ID}, 111, 'month', 0,
             now() - interval '2 days', now() - interval '1 day'
        FROM products WHERE code = 'premium_monthly'`;
    for (const path of ['/v1/plans', '/public/v1/plans']) {
      const { body } = await get(path);
      const amounts = (pricesOf(body, 'premium') ?? []).map((p) => p.amount_usd_cents);
      expect(amounts).not.toContain(111);
    }
  });

  test('an inactive plan is never read', async () => {
    await owner`UPDATE plans SET is_active = false WHERE code = 'gold'`;
    try {
      for (const path of ['/v1/plans', '/public/v1/plans']) {
        const { body } = await get(path);
        expect(body.plans.map((p) => p.code)).toEqual(['free', 'premium']);
      }
    } finally {
      await owner`UPDATE plans SET is_active = true WHERE code = 'gold'`;
    }
  });

  test('a plan whose only product is inactive is not sold: prices []', async () => {
    await owner`UPDATE products SET is_active = false WHERE code = 'gold_monthly'`;
    try {
      const { body } = await get('/v1/plans');
      expect(pricesOf(body, 'gold')).toEqual([]);
    } finally {
      await owner`UPDATE products SET is_active = true WHERE code = 'gold_monthly'`;
    }
    expect(pricesOf((await get('/v1/plans')).body, 'gold')).toBeNull();
  });

  test('the cache life follows plans.cache_max_age_seconds, read at each request', async () => {
    expect((await get('/v1/plans')).res.headers.get('cache-control')).toBe('public, max-age=300');
    await withRemoteConfigForTest({ 'plans.cache_max_age_seconds': 60 }, async () => {
      for (const path of ['/v1/plans', '/public/v1/plans']) {
        expect((await get(path)).res.headers.get('cache-control')).toBe('public, max-age=60');
      }
    });
    await withRemoteConfigForTest({ 'plans.cache_max_age_seconds': null }, async () => {
      expect((await get('/v1/plans')).res.headers.get('cache-control')).toBe('no-cache');
    });
  });
});
