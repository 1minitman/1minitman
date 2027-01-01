import {
  clamp,
  countWording,
  createFilterCalls,
  draftProblem,
  relaxSuggested,
  toggleDealbreaker,
  toggleOption,
  type PreferenceSet,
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
    key: 'filters.count.aboutSpecs',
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
    // P-1408: preferences.pool_low_threshold moves the line; `more` and `few` still decide.
    expect(relaxSuggested({ count: 10, more: false, few: false }, 15)).toBe(true);
    expect(relaxSuggested({ count: 15, more: false, few: false }, 15)).toBe(false);
    expect(relaxSuggested({ count: 0, more: false, few: true }, 1)).toBe(true);
    expect(relaxSuggested({ count: 500, more: true, few: false }, 100)).toBe(false);
  });
});

describe('P3 sections (P-0780)', () => {
  const SET = (over: Partial<PreferenceSet> = {}): PreferenceSet => ({
    key: 'smoking',
    label_key: 'set.smoking',
    question_key: null,
    multi_select: false,
    max_select: null,
    can_be_dealbreaker: true,
    premium_only: false,
    ...over,
  });

  test("the sections and a set's options, in order, from their routes", async () => {
    const client = {
      GET: jest.fn(async (path: string) =>
        path === '/v1/me/preference-sets'
          ? { data: { items: [SET()] } }
          : {
              data: {
                type: 'option-set.smoking',
                items: [
                  {
                    id: 2,
                    key: 'sometimes',
                    label_key: 'opt.smoking.sometimes',
                    sort: 2,
                    is_prefer_not_to_say: false,
                  },
                  {
                    id: 1,
                    key: 'never',
                    label_key: 'opt.smoking.never',
                    sort: 1,
                    is_prefer_not_to_say: false,
                  },
                ],
                next_cursor: null,
                prev_cursor: null,
                has_more: false,
              },
            },
      ),
      PUT: jest.fn(),
      POST: jest.fn(),
    };
    const calls = createFilterCalls(client as never);
    expect((await calls.preferenceSets()).map((set) => set.key)).toEqual(['smoking']);
    expect((await calls.setOptions('smoking')).map((option) => option.key)).toEqual([
      'never',
      'sometimes',
    ]);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/options/{type}', {
      params: { path: { type: 'option-set.smoking' } },
    });
  });

  test('single-select replaces; multi-select adds up to max_select; the last removal lifts the deal-breaker', () => {
    const empty = { options: {}, dealbreakers: [] as string[] };
    expect(toggleOption(empty, SET(), 'never').options).toEqual({ smoking: ['never'] });
    expect(
      toggleOption({ options: { smoking: ['never'] }, dealbreakers: [] }, SET(), 'sometimes')
        .options,
    ).toEqual({ smoking: ['sometimes'] });
    const multi = SET({ key: 'pets', multi_select: true, max_select: 2 });
    let draft = toggleOption(empty, multi, 'dog');
    draft = toggleOption(draft, multi, 'cat');
    expect(toggleOption(draft, multi, 'bird').options).toEqual({ pets: ['dog', 'cat'] });
    const withBreaker = { options: { pets: ['dog'] }, dealbreakers: ['pets'] };
    expect(toggleOption(withBreaker, multi, 'dog')).toEqual({ options: {}, dealbreakers: [] });
  });

  test('a deal-breaker needs an option chosen first; a second tap lifts it', () => {
    expect(toggleDealbreaker({ options: {}, dealbreakers: [] }, 'smoking').dealbreakers).toEqual(
      [],
    );
    const chosen = { options: { smoking: ['never'] }, dealbreakers: [] as string[] };
    const on = toggleDealbreaker(chosen, 'smoking');
    expect(on.dealbreakers).toEqual(['smoking']);
    expect(toggleDealbreaker({ ...chosen, ...on }, 'smoking').dealbreakers).toEqual([]);
  });
});
