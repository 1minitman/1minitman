import { permitted, problem, type FakeConsole } from './console-api';

// A21's plans and prices (P-1209) on the fake API. The plans as the API ranks them. Prices: Premium
// on the App Store at version 2 ($2.50, 3 trial days, version 1 closed), Premium on Flutterwave
// still `TBD:` ("Not set"), Gold on Google Play ($9.75) and the Black Badge on the App Store. A new
// version or a close answers 202 with an approval, as the API's routes do; closing a closed version
// is 409. Made-up data.

export const PREMIUM_APP_STORE = '0191a2b3-c4d5-7e6f-8a9b-920000000002';
export const PREMIUM_OLD = '0191a2b3-c4d5-7e6f-8a9b-920000000001';
export const PREMIUM_WEB = '0191a2b3-c4d5-7e6f-8a9b-920000000003';
export const GOLD_PLAY = '0191a2b3-c4d5-7e6f-8a9b-920000000004';
export const BADGE_APP_STORE = '0191a2b3-c4d5-7e6f-8a9b-920000000005';

const PLANS = [
  { code: 'free', rank: 0, grants_role: null, name_key: 'plan.free', is_active: true },
  { code: 'premium', rank: 1, grants_role: 'CLASSIC', name_key: 'plan.premium', is_active: true },
  { code: 'gold', rank: 2, grants_role: 'SUPER', name_key: 'plan.gold', is_active: true },
];

const price = (over: { id: string } & Record<string, unknown>) => ({
  product: 'premium_monthly',
  plan: 'premium' as string | null,
  version: 1,
  provider: 'app_store',
  provider_product_id: 'com.example.premium.monthly',
  amount_usd_cents: 250,
  interval: 'month',
  trial_days: 3,
  valid_from: '2026-12-01T09:00:00.000Z',
  valid_to: null as string | null,
  is_active: true,
  ...over,
});

export const answerPlans = (console: FakeConsole) => {
  const prices = [
    price({
      id: PREMIUM_OLD,
      amount_usd_cents: 200,
      valid_from: '2026-07-01T09:00:00.000Z',
      valid_to: '2026-12-01T09:00:00.000Z',
      is_active: false,
    }),
    price({ id: PREMIUM_APP_STORE, version: 2 }),
    price({
      id: PREMIUM_WEB,
      provider: 'flutterwave',
      provider_product_id: 'TBD:premium_monthly:flutterwave',
    }),
    price({
      id: GOLD_PLAY,
      product: 'gold_monthly',
      plan: 'gold',
      provider: 'google_play',
      provider_product_id: 'com.example.gold.monthly',
      amount_usd_cents: 975,
      trial_days: 0,
    }),
    price({
      id: BADGE_APP_STORE,
      product: 'black_badge',
      plan: null,
      provider_product_id: 'com.example.badge',
      amount_usd_cents: 100,
      interval: 'none',
      trial_days: 0,
    }),
  ];
  const accepted = (n: number) => ({
    status: 202,
    json: {
      approval_id: `0191a2b3-c4d5-7e6f-8a9b-93000000000${n}`,
      status: 'pending',
      expires_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
    },
  });

  console.answer('GET /admin/v1/plans', () => ({ status: 200, json: { items: PLANS } }));
  console.answer('GET /admin/v1/prices', (_body, _state, _path, query) => ({
    status: 200,
    json: {
      items:
        query.get('history') === 'true' ? prices : prices.filter((item) => item.valid_to === null),
    },
  }));
  console.answer(
    'POST /admin/v1/prices',
    (_body, state) => permitted(state, 'plans.manage') ?? accepted(1),
  );
  for (const item of prices) {
    console.answer(`POST /admin/v1/prices/${item.id}/close`, (_body, state) => {
      const refused = permitted(state, 'plans.manage');
      if (refused) return refused;
      if (item.valid_to !== null) return problem(409, 'illegal_state');
      return accepted(2);
    });
  }
  return { prices };
};
