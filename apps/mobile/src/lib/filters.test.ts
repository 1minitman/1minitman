import { clamp, countWording, createFilterCalls, draftProblem, type Preferences } from './filters';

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
