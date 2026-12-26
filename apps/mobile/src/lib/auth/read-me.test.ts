import { onFreshMe, resetFreshMe } from './restored-me';
import { readMe, unsignedApi } from './session';

// P-1101: the /v1/me read with a fresh token goes to the query cache too (no second fetch).
jest.mock('../sentry', () => ({ reportError: jest.fn() }));
jest.mock('../api', () => ({
  ...jest.requireActual('../api'),
  parseResponse: (_schema: unknown, data: unknown) => data,
}));

afterEach(() => {
  resetFreshMe();
  jest.restoreAllMocks();
});

test('readMe hands the whole answer to the fresh-me listeners and returns the session fields', async () => {
  const answer = {
    id: 'me-1',
    status: 'active',
    onboarding_step: 10,
    onboarding_completed_at: null,
    locale: 'en',
    first_name: 'Ada',
    unread: { chats: 2, likes: 0, activity: 0, requests: 0 },
  };
  jest.spyOn(unsignedApi, 'GET').mockResolvedValue({ data: answer } as never);
  const heard = jest.fn();
  onFreshMe(heard);

  const member = await readMe('token-1');

  expect(heard).toHaveBeenCalledWith(answer, expect.any(Number));
  expect(member).toEqual({
    id: 'me-1',
    status: 'active',
    onboarding_step: 10,
    onboarding_completed_at: null,
    locale: 'en',
    first_name: 'Ada',
  });
});
