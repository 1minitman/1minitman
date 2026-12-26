import { ADMIN_ID, OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';
import { remoteRequest } from './config';

// Made-up A31f rate-limit policies and A31g markets for the fake API (MOD-02-ADM-02a), in the
// shapes `/admin/v1/security/rate-limits` and `/admin/v1/config/markets/*` serve. Keys, numbers,
// places and reasons are invented for the tests.

const at = '2026-11-18T15:00:00.000Z';
const hours = (from: number) => new Date(Date.now() + from * 3_600_000).toISOString();
const page = <T>(items: T[], next: string | null = null, prev: string | null = null) => ({
  items,
  next_cursor: next,
  prev_cursor: prev,
  has_more: next !== null,
});
const accepted = (id: string) => ({ approval_id: id, status: 'pending', expires_at: hours(72) });

// ---- Rate limits -----------------------------------------------------------------------------

export const RATE_LIMIT_REQUEST_ID = '00000000-0000-4000-8000-00000000a7e1';
export const RATE_LIMIT_ACCEPTED = '00000000-0000-4000-8000-00000000a7e2';
export const RATE_LIMIT_APPROVAL = '00000000-0000-4000-8000-00000000a7e3';

const policy = (key: string, change: Record<string, unknown> = {}) => ({
  key,
  scope: 'phone',
  max_requests: 3,
  window_seconds: 600,
  lockout_seconds: 1_800,
  algorithm: 'sliding_window',
  applies_to: 'POST /v1/test/confirm',
  is_active: true,
  fail_closed: false,
  description: `Test policy ${key}.`,
  approval_id: null,
  updated_by: null,
  updated_at: at,
  ...change,
});

/**
 * Three policies, A to Z: one changed through a request that refuses when the limiter is down
 * (P-1056), one off.
 */
export const rateLimits = () => [
  policy('otp.send.sms', {
    max_requests: 4,
    window_seconds: 3_600,
    lockout_seconds: null,
    applies_to: 'POST /v1/test/send',
    approval_id: RATE_LIMIT_APPROVAL,
    updated_by: OTHER_ADMIN_ID,
    fail_closed: true,
  }),
  policy('otp.verify.sms'),
  policy('signin.password', {
    scope: 'account_ip',
    max_requests: 10,
    window_seconds: 900,
    lockout_seconds: 900,
    algorithm: 'fixed_window',
    is_active: false,
  }),
];

/** A policy's version, as the API gives it in `ETag`. */
export const rateLimitEtag = (key: string) => `"rl-${key.length}"`;

export const rateLimitRequest = (change: Record<string, unknown> = {}) => ({
  ...remoteRequest(),
  id: RATE_LIMIT_REQUEST_ID,
  permission_key: 'security.rate_limits',
  action: 'security.rate_limits.update',
  target_type: 'rate_limit_policies',
  target_id: 'otp.verify.sms',
  payload: { before: { window_seconds: 600 }, after: { window_seconds: 900 } },
  reason: 'Wrong-code tries followed the sends.',
  requested_by: OTHER_ADMIN_ID,
  ...change,
});

/** Rate limits as the API answers them: the list, one policy with its version, a change (202). */
export const answerRateLimits = (console: FakeConsole, options: { requests?: unknown[] } = {}) => {
  const find = (path: string) => rateLimits().find((row) => path.endsWith(`/${row.key}`));
  console.answer('GET /admin/v1/security/rate-limits', (_body, state) => {
    const refused = permitted(state, 'security.rate_limits');
    return refused ?? { status: 200, json: page(rateLimits()) };
  });
  console.answer('GET /admin/v1/security/rate-limits/{key}', (_body, state, path) => {
    const refused = permitted(state, 'security.rate_limits');
    if (refused) return refused;
    const found = find(path);
    return found
      ? { status: 200, json: found, headers: { etag: rateLimitEtag(found.key) } }
      : problem(404, 'not_found');
  });
  console.answer('PATCH /admin/v1/security/rate-limits/{key}', (_body, state, path) => {
    const found = find(path);
    if (!found) return problem(404, 'not_found');
    const refused = permitted(state, 'security.rate_limits');
    if (refused) return refused;
    if (state.calls.at(-1)?.ifMatch !== rateLimitEtag(found.key)) {
      return problem(412, 'precondition_failed');
    }
    return { status: 202, json: accepted(RATE_LIMIT_ACCEPTED) };
  });
  console.answer('GET /admin/v1/approvals', (_body, _state, _path, query) => ({
    status: 200,
    json: page(
      query.get('target_type') === 'rate_limit_policies'
        ? (options.requests ?? [rateLimitRequest()])
        : [],
    ),
  }));
};

// ---- Markets ---------------------------------------------------------------------------------

export const CITY_REQUEST_ID = '00000000-0000-4000-8000-00000000c171';
export const CITY_ACCEPTED = '00000000-0000-4000-8000-00000000c172';

const country = (iso2: string, change: Record<string, unknown> = {}) => ({
  iso2,
  name_key: `country.${iso2.toLowerCase()}`,
  dial_code: '+000',
  emergency_number: '112',
  emergency_number_verified_by: ADMIN_ID,
  emergency_number_verified_at: at,
  is_launch_market: false,
  allows_international: false,
  default_locale: 'en',
  timezone_default: 'Africa/Lagos',
  default_market_status: 'waitlist',
  approval_id: null,
  created_at: at,
  updated_at: at,
  ...change,
});

/** A launch market with a verified number; one with a number nobody verified; one with none. */
export const countries = () => [
  country('GH', {
    dial_code: '+233',
    emergency_number: '999',
    emergency_number_verified_by: null,
    emergency_number_verified_at: null,
    timezone_default: 'Africa/Accra',
  }),
  country('NG', { dial_code: '+234', is_launch_market: true, default_market_status: null }),
  country('ZZ', { dial_code: '+999', emergency_number: null, emergency_number_verified_by: null }),
];

const city = (id: number, name: string, iso2: string, change: Record<string, unknown> = {}) => ({
  id,
  country: iso2,
  name,
  ascii_name: name,
  admin_area: 'Test Area',
  latitude: 6.5244,
  longitude: 3.3792,
  timezone: 'Africa/Lagos',
  is_popular: true,
  market_status: 'waitlist',
  launch_note_key: null,
  display_order: id,
  stats: null,
  approval_id: null,
  created_at: at,
  updated_at: at,
  ...change,
});

/** Testville is live in the launch market; Ghana's Westport and Northgate wait. */
export const cities = () => [
  city(101, 'Testville', 'NG', { market_status: 'live' }),
  city(102, 'Westport', 'GH', { latitude: 5.6037, longitude: -0.187, timezone: 'Africa/Accra' }),
  city(103, 'Northgate', 'GH', { market_status: 'beta', timezone: 'Africa/Accra' }),
];

export const cityEtag = (id: number) => `"city-${id}"`;

export const languages = () =>
  [
    ['yo', 'Yorùbá', 80, false],
    ['en', 'English', 100, true],
    ['pcm', 'Naijá', 90, true],
  ].map(([code, native, popularity, app]) => ({
    code,
    name_key: `language.${String(code)}`,
    native_name: native,
    aliases: code === 'pcm' ? ['Pidgin'] : [],
    is_app_locale: app,
    popularity,
    is_active: true,
    etag: `"${String(code)}"`,
  }));

/** Northgate waiting to go live. */
export const cityRequest = (change: Record<string, unknown> = {}) => ({
  ...remoteRequest(),
  id: CITY_REQUEST_ID,
  permission_key: 'config.markets',
  action: 'config.markets.city_update',
  target_type: 'cities',
  target_id: '103',
  payload: { before: { market_status: 'beta' }, after: { market_status: 'live' } },
  reason: 'Beta went well; legal review done.',
  requested_by: OTHER_ADMIN_ID,
  ...change,
});

/**
 * Markets as the API answers them: countries, cities, languages, one city with its version, a
 * status change (202, warning when the country's number is unverified), and the country names.
 */
export const answerMarkets = (console: FakeConsole, options: { requests?: unknown[] } = {}) => {
  const read = (state: Parameters<typeof permitted>[0]) => permitted(state, 'config.markets');
  const find = (path: string) => cities().find((row) => path.endsWith(`/${row.id}`));
  console.answer('GET /admin/v1/config/markets/countries', (_body, state) => {
    return read(state) ?? { status: 200, json: page(countries()) };
  });
  console.answer('GET /admin/v1/config/markets/cities', (_body, state) => {
    return read(state) ?? { status: 200, json: page(cities()) };
  });
  console.answer('GET /admin/v1/config/markets/cities/{id}', (_body, state, path) => {
    const refused = read(state);
    if (refused) return refused;
    const found = find(path);
    return found
      ? { status: 200, json: found, headers: { etag: cityEtag(found.id) } }
      : problem(404, 'not_found');
  });
  console.answer('PATCH /admin/v1/config/markets/cities/{id}', (body, state, path) => {
    const found = find(path);
    if (!found) return problem(404, 'not_found');
    const refused = read(state);
    if (refused) return refused;
    if (state.calls.at(-1)?.ifMatch !== cityEtag(found.id)) {
      return problem(412, 'precondition_failed');
    }
    const status = (body as { market_status?: string }).market_status;
    const unverified =
      countries().find((row) => row.iso2 === found.country)?.emergency_number_verified_at === null;
    return {
      status: 202,
      json: {
        ...accepted(CITY_ACCEPTED),
        warnings:
          unverified && (status === 'live' || status === 'beta')
            ? [
                {
                  code: 'emergency_number_unverified',
                  detail: `${found.country} has no verified emergency number.`,
                },
              ]
            : [],
      },
    };
  });
  console.answer('GET /admin/v1/config/markets/languages', (_body, state) => {
    return read(state) ?? { status: 200, json: { items: languages() } };
  });
  console.answer('GET /admin/v1/approvals', (_body, _state, _path, query) => ({
    status: 200,
    json: page(query.get('target_type') === 'cities' ? (options.requests ?? [cityRequest()]) : []),
  }));
  console.answer('GET /admin/v1/i18n', (_body, state, _path, query) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    if (query.get('key_prefix') !== 'country.') return { status: 200, json: page([]) };
    return {
      status: 200,
      json: page(
        [
          ['country.gh', 'Ghana'],
          ['country.ng', 'Nigeria'],
        ].map(([key, value]) => ({
          key,
          locale: 'en',
          value,
          description: null,
          is_icu: false,
          status: 'published',
          max_length: null,
          updated_by: null,
          updated_at: at,
          reviewed_by: null,
          reviewed_at: null,
        })),
      ),
    };
  });
};
