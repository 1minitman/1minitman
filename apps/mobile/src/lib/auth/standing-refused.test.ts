import type { AppError } from '../errors';
import type * as SessionModule from './session';

// P-1102 (TRX-876): a mid-session standing refusal (P-1012, X4) tells the app's providers, which
// refetch the account status and entitlements, as well as reading the member again.
const mockSetStandingRefusalHandler = jest.fn();
jest.mock('../api', () => ({
  ...jest.requireActual<object>('../api'),
  setStandingRefusalHandler: (handler: unknown) => mockSetStandingRefusalHandler(handler),
}));
jest.mock('../sentry', () => ({ reportError: jest.fn() }));

test('the standing refusal handler tells the registered listener, once, until it stops', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the mock
  const { onStandingRefused, session } = require('./session') as typeof SessionModule;
  jest.spyOn(session, 'rereadMember').mockResolvedValue(undefined);
  const handler = mockSetStandingRefusalHandler.mock.calls.at(-1)?.[0] as (e: AppError) => void;
  expect(handler).toBeInstanceOf(Function);

  const refreshed = jest.fn();
  const stop = onStandingRefused(refreshed);
  handler({ reason: 'suspended' } as AppError);
  expect(refreshed).toHaveBeenCalledTimes(1);
  expect(session.rereadMember).toHaveBeenCalledTimes(1);

  stop();
  handler({ reason: 'deletion_state' } as AppError);
  expect(refreshed).toHaveBeenCalledTimes(1);
  expect(session.rereadMember).toHaveBeenCalledTimes(2);
});
