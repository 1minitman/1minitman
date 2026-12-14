import { describe, expect, test } from 'bun:test';
import { createApp } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';
import {
  createPlans,
  isChargeable,
  plansCacheControl,
  plansETag,
  shapeCompareRows,
  shapePlans,
  unwiredPlans,
  type PlansStore,
} from './index';
import type { CompareRowData, PlanRow, PriceRow } from './domain/plans';

// MOD-10-API-01 (P-0506; TRX-297): the plans read's shaping, cache headers and routes.

const PLANS: PlanRow[] = [
  {
    code: 'gold',
    rank: 2,
    name_key: 'plan.gold',
    tagline_key: null,
    key_perk_keys: ['perk.a'],
    tier_colour_light: '#8A6414',
    tier_colour_dark: '#D4A64A',
  },
  {
    code: 'free',
    rank: 0,
    name_key: 'plan.free',
    tagline_key: 'plan.free.tagline',
    key_perk_keys: null,
    tier_colour_light: '#858583',
    tier_colour_dark: '#737371',
  },
  {
    code: 'premium',
    rank: 1,
    name_key: 'plan.premium',
    tagline_key: null,
    key_perk_keys: [],
    tier_colour_light: '#6E737B',
    tier_colour_dark: '#B4B9C1',
  },
];

const price = (over: Partial<PriceRow>): PriceRow => ({
  plan_code: 'premium',
  provider: 'app_store',
  provider_product_id: 'com.example.premium.monthly',
  amount_usd_cents: 250,
  currency: 'USD',
  interval: 'month',
  trial_days: 3,
  ...over,
});

describe('plans shaping', () => {
  test('a store placeholder id is never chargeable; a real one is', () => {
    expect(isChargeable({ provider_product_id: 'TBD:premium_monthly:app_store' })).toBe(false);
    expect(isChargeable({ provider_product_id: '  ' })).toBe(false);
    expect(isChargeable({ provider_product_id: 'com.example.premium.monthly' })).toBe(true);
  });

  test('by rank; [] for a plan no product sells, null when every price is a placeholder', () => {
    const out = shapePlans(
      PLANS,
      [
        price({ plan_code: 'premium', provider_product_id: 'TBD:premium_monthly:app_store' }),
        price({ plan_code: 'gold', provider_product_id: 'TBD:gold_monthly:google_play' }),
      ],
      new Set(['premium', 'gold']),
    );
    expect(out.plans.map((p) => [p.code, p.prices])).toEqual([
      ['free', []],
      ['premium', null],
      ['gold', null],
    ]);
    expect(out.plans[0]).toMatchObject({
      tagline_key: 'plan.free.tagline',
      key_perk_keys: [],
      tier_colour: { light: '#858583', dark: '#737371' },
    });
  });

  test('chargeable prices only, by provider; placeholders beside them are dropped', () => {
    const out = shapePlans(
      PLANS,
      [
        price({ provider: 'google_play', amount_usd_cents: 250 }),
        price({ provider: 'app_store', amount_usd_cents: 250 }),
        price({ provider: 'flutterwave', provider_product_id: 'TBD:premium_monthly:flutterwave' }),
      ],
      new Set(['premium']),
    );
    const premium = out.plans.find((p) => p.code === 'premium')!;
    expect(premium.prices).toEqual([
      {
        provider: 'app_store',
        amount_usd_cents: 250,
        currency: 'USD',
        interval: 'month',
        trial_days: 3,
      },
      {
        provider: 'google_play',
        amount_usd_cents: 250,
        currency: 'USD',
        interval: 'month',
        trial_days: 3,
      },
    ]);
    expect(JSON.stringify(out)).not.toContain('provider_product_id');
    expect(JSON.stringify(out)).not.toContain('com.example');
  });

  test('ties order by interval, then amount; ranks tie by code', () => {
    const tied = shapePlans(
      [PLANS[2]!, { ...PLANS[2]!, code: 'gold' }],
      [
        price({ interval: 'none', amount_usd_cents: 900 }),
        price({ interval: 'month', amount_usd_cents: 500 }),
        price({ interval: 'month', amount_usd_cents: 100 }),
      ],
      new Set(['premium']),
    );
    expect(tied.plans.map((p) => p.code)).toEqual(['gold', 'premium']);
    expect(tied.plans[1]!.prices!.map((p) => [p.interval, p.amount_usd_cents])).toEqual([
      ['month', 100],
      ['month', 500],
      ['none', 900],
    ]);
  });

  test('compare rows: copy keys only, null stays null, a row behind an off flag is left out', () => {
    const rows: CompareRowData[] = [
      {
        key: 'a',
        label_key: 'compare.a',
        note_key: null,
        free_value_key: null,
        premium_value_key: 'compare.a.premium',
        gold_value_key: null,
        feature_flag: null,
      },
      {
        key: 'b',
        label_key: 'compare.b',
        note_key: 'compare.b.note',
        free_value_key: 'x',
        premium_value_key: 'y',
        gold_value_key: 'z',
        feature_flag: 'calls.enabled',
      },
      {
        key: 'c',
        label_key: 'compare.c',
        note_key: null,
        free_value_key: null,
        premium_value_key: null,
        gold_value_key: null,
        feature_flag: 'groups.enabled',
      },
    ];
    expect(shapeCompareRows(rows, (k) => k === 'groups.enabled')).toEqual([
      {
        key: 'a',
        label_key: 'compare.a',
        note_key: null,
        values: { free: null, premium: 'compare.a.premium', gold: null },
      },
      {
        key: 'c',
        label_key: 'compare.c',
        note_key: null,
        values: { free: null, premium: null, gold: null },
      },
    ]);
  });

  test('the tag follows the body; the cache life is the config value, or no-cache when unset', () => {
    const a = plansETag({ plans: [] });
    expect(a).toMatch(/^"[0-9a-f]{32}"$/);
    expect(plansETag({ plans: [] })).toBe(a);
    expect(plansETag(shapePlans(PLANS, [], new Set()))).not.toBe(a);
    expect(plansCacheControl(300)).toBe('public, max-age=300');
    expect(plansCacheControl(0)).toBe('public, max-age=0');
    expect(plansCacheControl(null)).toBe('no-cache');
  });
});

const store = (over: Partial<PlansStore> = {}): PlansStore => ({
  plans: async () => PLANS,
  prices: async () => [price({})],
  soldPlans: async () => ['premium', 'gold'],
  compareRows: async () => [
    {
      key: 'a',
      label_key: 'compare.a',
      note_key: null,
      free_value_key: null,
      premium_value_key: null,
      gold_value_key: null,
      feature_flag: 'flag.off',
    },
    {
      key: 'b',
      label_key: 'compare.b',
      note_key: null,
      free_value_key: null,
      premium_value_key: null,
      gold_value_key: null,
      feature_flag: null,
    },
  ],
  ...over,
});

describe('createPlans', () => {
  test('member: plans only; public: plus the compare rows its flags allow', async () => {
    const asked: string[] = [];
    const plans = createPlans({
      store: store(),
      maxAgeSeconds: async () => 120,
      flagOn: async (key) => {
        asked.push(key);
        return false;
      },
    });
    const member = await plans.member();
    expect(Object.keys(member.body)).toEqual(['plans']);
    expect(member.cacheControl).toBe('public, max-age=120');
    const pub = await plans.public();
    expect(pub.body.compare_rows.map((r) => r.key)).toEqual(['b']);
    expect(asked).toEqual(['flag.off']);
    expect(pub.etag).not.toBe(member.etag);
  });
});

const app = (
  plans = createPlans({ store: store(), maxAgeSeconds: async () => 300, flagOn: async () => true }),
) => {
  const base = testAppDeps();
  return createApp({ ...base, surfaces: { ...base.surfaces, plans } });
};

describe('plans routes', () => {
  test('GET /v1/plans and /public/v1/plans: no sign-in, the tag, the cache life and a 304', async () => {
    const a = app();
    for (const path of ['/v1/plans', '/public/v1/plans']) {
      const res = await a.request(path);
      expect(res.status).toBe(200);
      const tag = res.headers.get('etag')!;
      expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(res.headers.get('cache-control')).toBe('public, max-age=300');
      const body = (await res.json()) as Record<string, unknown>;
      expect('compare_rows' in body).toBe(path.startsWith('/public'));
      expect(JSON.stringify(body)).not.toContain('provider_product_id');
      const again = await a.request(path, { headers: { 'if-none-match': `W/${tag}` } });
      expect(again.status).toBe(304);
      expect(again.headers.get('etag')).toBe(tag);
      const other = await a.request(path, { headers: { 'if-none-match': '"other"' } });
      expect(other.status).toBe(200);
    }
  });

  test('GET /v1/plans: the same bytes and tag with or without a member Authorization header', async () => {
    const a = app();
    const anonymous = await a.request('/v1/plans');
    const signedIn = await a.request('/v1/plans', {
      headers: { authorization: 'Bearer member-access-token' },
    });
    expect(anonymous.status).toBe(200);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.text()).toBe(await anonymous.text());
    expect(signedIn.headers.get('etag')).toBe(anonymous.headers.get('etag'));
  });

  test('unwired, both answer 503', async () => {
    const base = testAppDeps();
    const a = createApp(base);
    for (const path of ['/v1/plans', '/public/v1/plans']) {
      expect((await a.request(path)).status).toBe(503);
    }
    await expect(unwiredPlans.member()).rejects.toThrow();
    await expect(unwiredPlans.public()).rejects.toThrow();
  });
});
