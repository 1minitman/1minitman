import { act, renderHook } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import { locationAccess, servicesOn, type LocationAccess } from './location';
import { LOCATION_OFF_ROUTE, useLocationOffCheck } from './location-off-check';

// P-1192 (TRX-966): OB3's `off`, checked on resume, over a stand-in device and router.
const mockRouter = { push: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('./location', () => ({ locationAccess: jest.fn(), servicesOn: jest.fn() }));
const access = jest.mocked(locationAccess);
const services = jest.mocked(servicesOn);

const ON: LocationAccess = { state: 'granted', precise: true };
const DENIED: LocationAccess = { state: 'denied', canAskAgain: false };

let listener: ((state: AppStateStatus) => void) | null = null;
const remove = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  listener = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, next) => {
    listener = next as (state: AppStateStatus) => void;
    return { remove } as never;
  });
  access.mockResolvedValue(ON);
  services.mockResolvedValue(true);
});

const resume = async () => {
  await act(async () => listener?.('active'));
};

test('on, then turned off in Settings while away: OB3 with cause off, once', async () => {
  await renderHook(() => useLocationOffCheck());
  await act(async () => undefined);
  access.mockResolvedValue(DENIED);
  await resume();
  expect(mockRouter.push).toHaveBeenCalledWith(LOCATION_OFF_ROUTE);
  expect(LOCATION_OFF_ROUTE).toBe('/permissions/location?cause=off');
  // Still off at the next resume: not again.
  await resume();
  expect(mockRouter.push).toHaveBeenCalledTimes(1);
});

test('on, then location services turned off: OB3', async () => {
  await renderHook(() => useLocationOffCheck());
  await act(async () => undefined);
  services.mockResolvedValue(false);
  await resume();
  expect(mockRouter.push).toHaveBeenCalledWith(LOCATION_OFF_ROUTE);
});

test('still on at resume: nothing', async () => {
  await renderHook(() => useLocationOffCheck());
  await resume();
  expect(mockRouter.push).not.toHaveBeenCalled();
});

test('never on (a city instead, or no at C6): never OB3', async () => {
  access.mockResolvedValue(DENIED);
  await renderHook(() => useLocationOffCheck());
  await resume();
  await resume();
  expect(mockRouter.push).not.toHaveBeenCalled();
});

test('only a return to the foreground checks; leaving does not', async () => {
  await renderHook(() => useLocationOffCheck());
  await act(async () => undefined);
  access.mockResolvedValue(DENIED);
  await act(async () => listener?.('background'));
  expect(mockRouter.push).not.toHaveBeenCalled();
});

test('a failed read changes nothing, and the listener goes with the screen', async () => {
  const { unmount } = await renderHook(() => useLocationOffCheck());
  await act(async () => undefined);
  access.mockRejectedValue(new Error('no module'));
  await resume();
  expect(mockRouter.push).not.toHaveBeenCalled();
  await unmount();
  expect(remove).toHaveBeenCalled();
});

// Review of #1148: two resumes close together must not open OB3 twice.
test('a resume while a check is still reading: one check, OB3 once', async () => {
  await renderHook(() => useLocationOffCheck());
  await act(async () => undefined);
  let answer: (value: LocationAccess) => void = () => undefined;
  access.mockImplementation(
    () =>
      new Promise<LocationAccess>((resolve) => {
        answer = resolve;
      }),
  );
  await act(async () => {
    listener?.('active');
    listener?.('active');
  });
  await act(async () => answer(DENIED));
  expect(access).toHaveBeenCalledTimes(2);
  expect(mockRouter.push).toHaveBeenCalledTimes(1);
});
