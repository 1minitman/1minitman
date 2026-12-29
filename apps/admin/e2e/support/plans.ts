import { permitted, problem, type FakeConsole } from './console-api';

// A21's plans and prices (P-1209) on the fake API. The plans as the API ranks them. Prices: Premium
// on the App Store at version 2 ($2.50, 3 trial days, version 1 closed), Premium on Flutterwave
// still `TBD:` ("Not set"), Gold on Google Play ($9.75) and the Black Badge on the App Store. A new
// version or a close answers 202 with an approval, as the API's routes do; closing a closed version
// is 409. The entitlement matrix (P-1225, TRX-999) answers 202, or 422 naming read-only keys.
// Trials (P-1226, TRX-1000): four rows, newest first, two a page; `user_id` keeps one member's.
// Made-up data.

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
  pending_approval_id: null as string | null,
  ...over,
});

/** P-1253 (TRX-1027): the request a waiting price or matrix change names. */
export const WAITING_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-931253000001';

/** P-1253: a price version, or the matrix, with a change already waiting for approval. */
export interface PlansWaiting {
  price?: string;
  matrix?: boolean;
}

export const answerPlans = (console: FakeConsole, waiting: PlansWaiting = {}) => {
  const listed = [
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
  const prices = listed.map((item) =>
    item.id === waiting.price ? { ...item, pending_approval_id: WAITING_APPROVAL } : item,
  );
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
  // P-1225 (TRX-999): the entitlement matrix, a few keys of each type and the three read-only ones.
  console.answer('GET /admin/v1/entitlements/matrix', () => ({
    status: 200,
    json: { ...MATRIX, pending_approval_id: waiting.matrix ? WAITING_APPROVAL : null },
  }));
  console.answer('PUT /admin/v1/entitlements/matrix', (body, state) => {
    const refused = permitted(state, 'plans.manage');
    if (refused) return refused;
    const keys = ((body as { changes?: { key: string }[] } | null)?.changes ?? []).map(
      (change) => change.key,
    );
    const readOnly = [...new Set(keys.filter((key) => READ_ONLY.includes(key)))].sort();
    if (readOnly.length > 0) return problem(422, 'validation', { read_only_keys: readOnly });
    return accepted(3);
  });
  console.answer('GET /admin/v1/trials', (_body, _state, _path, query) => {
    const member = query.get('user_id');
    const rows = TRIALS.filter((item) => !member || item.user_id === member);
    const start = query.get('cursor') === 'trials-2' ? 2 : 0;
    const items = rows.slice(start, start + 2);
    const more = start + 2 < rows.length;
    return {
      status: 200,
      json: { items, next_cursor: more ? 'trials-2' : null, prev_cursor: null, has_more: more },
    };
  });
  return { prices };
};

export const TRIAL_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-8d00000abcd1';
export const OTHER_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-8d00000abcd2';
export const TRIAL_SUB = '0191a2b3-c4d5-7e6f-8a9b-810000000001';
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString();
const trial = (n: number, over: Record<string, unknown>) => ({
  id: `0191a2b3-c4d5-7e6f-8a9b-94000000000${n}`,
  user_id: TRIAL_MEMBER,
  plan: 'premium',
  provider: 'app_store',
  subscription_id: null as string | null,
  started_at: day(-1),
  ends_at: day(2),
  converted_at: null as string | null,
  cancelled_at: null as string | null,
  ...over,
});
export const TRIALS = [
  trial(1, {}),
  trial(2, {
    user_id: OTHER_MEMBER,
    provider: 'google_play',
    started_at: day(-5),
    ends_at: day(-2),
    converted_at: '2026-12-20T10:00:00.000Z',
    subscription_id: TRIAL_SUB,
  }),
  trial(3, {
    provider: 'flutterwave',
    started_at: day(-10),
    ends_at: day(-7),
    cancelled_at: '2026-12-19T10:00:00.000Z',
  }),
  trial(4, { user_id: OTHER_MEMBER, started_at: day(-20), ends_at: day(-17) }),
];

const READ_ONLY = ['discovery.specs_per_day', 'spotlight.turns_per_week', 'spotlight.priority'];
const row = (...values: unknown[]) =>
  Object.fromEntries(
    ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'].map((r, i) => [r, values[i]]),
  );
const cells: Record<string, unknown[]> = {
  'discovery.specs_per_day': [25, 25, 50, null, null],
  'chat.read_receipts': [false, false, false, false, true],
  'chat.open_conversations': [0, 0, 0, 20, null],
  'media.photos_max': [1, 3, 3, 6, 20],
  'spotlight.turns_per_week': [0, 0, 0, 3, 3],
  'spotlight.priority': [false, false, false, false, true],
};
const byRole = Object.entries(cells).map(([key, values]) => [key, row(...values)] as const);
export const MATRIX = {
  version: 7,
  entitlements: [
    { key: 'discovery.specs_per_day', value_type: 'int_or_unlimited', description: 'Daily specs' },
    { key: 'chat.read_receipts', value_type: 'bool', description: 'Read receipts' },
    { key: 'chat.open_conversations', value_type: 'int_or_unlimited', description: 'Open chats' },
    { key: 'media.photos_max', value_type: 'int', description: 'Photos at most' },
    { key: 'spotlight.turns_per_week', value_type: 'int', description: 'Spotlight turns a week' },
    { key: 'spotlight.priority', value_type: 'bool', description: 'Spotlight priority' },
  ],
  values: Object.fromEntries(
    ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'].map((role) => [
      role,
      Object.fromEntries(byRole.map(([key, values]) => [key, values[role]])),
    ]),
  ),
};
