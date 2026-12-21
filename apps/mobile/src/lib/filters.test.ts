import {
  clamp,
  countWording,
  createFilterCalls,
  draftProblem,
  relaxSuggested,
  type Preferences,
} from './filters';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// D1·F's calls and rules (P-0732), against a mocked HTTP layer.
const PREFS: Preferences = {
  show_me: 'women',
  age_min: 24,
  age_max: 34,
  max_distance_km: 25,
  intentions: ['long_term'],
  verified_only: false,
  active_this_week: false,
  include_international: false,
  open_to_long_distance: false,
  open_to_relocating: false,
  open_when_travelling: false,
  options: { smoking: ['never'] },
  dealbreakers: [],
  languages: ['en'],
};

test('read, save the whole document, and count a draft in the body', async () => {
  const count = { count: 25, more: false, few: false };
  const client = {
    GET: jest.fn(async () => ({ data: PREFS })),
    PUT: jest.fn(async () => ({ data: PREFS })),
    POST: jest.fn(async () => ({ data: count })),
  };
  const calls = createFilterCalls(client);
  await expect(calls.read()).resolves.toEqual(PREFS);
  await calls.save(PREFS);
  expect(client.PUT).toHaveBeenCalledWith('/v1/me/preferences', { body: PREFS });
  await expect(calls.count(PREFS)).resolves.toEqual(count);
  expect(client.POST).toHaveBeenCalledWith('/v1/discovery/count', { body: PREFS });
});

test('the count is worded as approximate: about N, 999+, fewer than 5, none', () => {
  expect(countWording({ count: 25, more: false, few: false })).toEqual({
    key: 'filters.count.about',
    count: 25,
  });
  expect(countWording({ count: 999, more: true, few: false })).toEqual({
    key: 'filters.count.more',
    count: 999,
  });
  expect(countWording({ count: 0, more: false, few: true })).toEqual({ key: 'filters.count.few' });
  expect(countWording({ count: 0, more: false, few: false })).toEqual({
    key: 'filters.count.none',
  });
});

test('a draft needs a real age range and at least one intention; steppers stay in bounds', () => {
  expect(draftProblem(PREFS)).toBeNull();
  expect(draftProblem({ ...PREFS, age_min: 35 })).toBe('age_range');
  expect(draftProblem({ ...PREFS, intentions: [] })).toBe('no_intention');
  expect(clamp(0, 1, 500)).toBe(1);
  expect(clamp(503, 1, 500)).toBe(500);
  expect(clamp(24.6, 18, 99)).toBe(25);
});

describe('P3 (P-0778)', () => {
  test('the saved count, and every page of languages', async () => {
    const lang = (code: string) => ({
      code,
      name_key: `lang.${code}`,
      native_name: code.toUpperCase(),
      aliases: [],
      is_app_locale: false,
    });
    const page = (items: unknown[], cursor: string | null) => ({
      type: 'languages',
      items,
      next_cursor: cursor,
      prev_cursor: null,
      has_more: cursor !== null,
    });
    const client = {
      GET: jest.fn(async (path: string, init?: { params?: { query?: { cursor?: string } } }) => {
        if (path === '/v1/discovery/count') return { data: { count: 5, more: false, few: false } };
        return {
          data: init?.params?.query?.cursor
            ? page([lang('yo')], null)
            : page([lang('en'), lang('fr')], 'c2'),
        };
      }),
      PUT: jest.fn(),
      POST: jest.fn(),
    };
    const calls = createFilterCalls(client as never);
    await expect(calls.savedCount()).resolves.toEqual({ count: 5, more: false, few: false });
    expect((await calls.languages()).map((l) => l.code)).toEqual(['en', 'fr', 'yo']);
    expect(client.GET).toHaveBeenCalledWith('/v1/options/{type}', {
      params: { path: { type: 'languages' }, query: { cursor: 'c2' } },
    });
  });

  test('relax a filter below 10: few, none and 5; not at 10 or with more', () => {
    expect(relaxSuggested({ count: 0, more: false, few: true })).toBe(true);
    expect(relaxSuggested({ count: 0, more: false, few: false })).toBe(true);
    expect(relaxSuggested({ count: 5, more: false, few: false })).toBe(true);
    expect(relaxSuggested({ count: 10, more: false, few: false })).toBe(false);
    expect(relaxSuggested({ count: 999, more: true, few: false })).toBe(false);
  });
});
