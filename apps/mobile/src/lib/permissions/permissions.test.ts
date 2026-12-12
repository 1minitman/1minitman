import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { accessOf, askForLocation, currentPoint, locationAccess } from './location';
import { askForPush, permissionOf, pushToken } from './notifications';

jest.mock('expo-location', () => ({
  PermissionStatus: { GRANTED: 'granted', UNDETERMINED: 'undetermined', DENIED: 'denied' },
  LocationAccuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(),
  requestForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));
jest.mock('expo-notifications', () => ({
  PermissionStatus: { GRANTED: 'granted', UNDETERMINED: 'undetermined', DENIED: 'denied' },
  IosAuthorizationStatus: { NOT_DETERMINED: 0, DENIED: 1, AUTHORIZED: 2, PROVISIONAL: 3 },
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
}));
const mockExtra: { current: unknown } = { current: { eas: { projectId: 'eas-project' } } };
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return { extra: mockExtra.current };
    },
  },
}));

const base = { expires: 'never' as const, canAskAgain: true };
type LocationResponse = Parameters<typeof accessOf>[0];
const location = (extra: Partial<LocationResponse>): LocationResponse =>
  ({ ...base, status: 'granted', granted: true, ...extra }) as LocationResponse;

afterEach(() => {
  jest.clearAllMocks();
  mockExtra.current = { eas: { projectId: 'eas-project' } };
});

describe('location adapter', () => {
  it('reads precise or approximate from the platform’s accuracy', () => {
    expect(accessOf(location({}))).toEqual({ state: 'granted', precise: true });
    expect(accessOf(location({ ios: { scope: 'whenInUse', accuracy: 'reduced' } }))).toEqual({
      state: 'granted',
      precise: false,
    });
    expect(accessOf(location({ android: { accuracy: 'coarse' } }))).toEqual({
      state: 'granted',
      precise: false,
    });
    expect(accessOf(location({ android: { accuracy: 'fine' } }))).toEqual({
      state: 'granted',
      precise: true,
    });
  });

  it('tells undetermined from denied, and whether the system can ask again', () => {
    expect(accessOf(location({ status: 'undetermined' as never, granted: false }))).toEqual({
      state: 'undetermined',
    });
    expect(
      accessOf(location({ status: 'denied' as never, granted: false, canAskAgain: false })),
    ).toEqual({ state: 'denied', canAskAgain: false });
  });

  it('reads, asks and locates through the module', async () => {
    jest.mocked(Location.getForegroundPermissionsAsync).mockResolvedValue(location({}));
    jest
      .mocked(Location.requestForegroundPermissionsAsync)
      .mockResolvedValue(location({ status: 'denied' as never, granted: false }));
    jest.mocked(Location.getCurrentPositionAsync).mockResolvedValue({
      coords: { latitude: 6.5244, longitude: 3.3792 },
    } as never);
    expect(await locationAccess()).toEqual({ state: 'granted', precise: true });
    expect(await askForLocation()).toEqual({ state: 'denied', canAskAgain: true });
    expect(await currentPoint()).toEqual({ latitude: 6.5244, longitude: 3.3792 });
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledWith({ accuracy: 3 });
  });
});

describe('notifications adapter', () => {
  type PushResponse = Parameters<typeof permissionOf>[0];
  const push = (extra: Partial<PushResponse>): PushResponse =>
    ({ ...base, status: 'granted', granted: true, ...extra }) as PushResponse;

  it('maps the system’s answer to os_permission', () => {
    expect(permissionOf(push({}))).toBe('granted');
    expect(permissionOf(push({ ios: { status: 3 } as never }))).toBe('provisional');
    expect(permissionOf(push({ status: 'denied' as never, granted: false }))).toBe('denied');
    expect(permissionOf(push({ status: 'undetermined' as never, granted: false }))).toBeNull();
  });

  it('asks the system; an unanswered prompt counts as denied', async () => {
    jest.mocked(Notifications.requestPermissionsAsync).mockResolvedValueOnce(push({}));
    expect(await askForPush()).toBe('granted');
    jest
      .mocked(Notifications.requestPermissionsAsync)
      .mockResolvedValueOnce(push({ status: 'undetermined' as never, granted: false }));
    expect(await askForPush()).toBe('denied');
  });

  it('gets the token for the EAS project; none without a project or when refused', async () => {
    jest
      .mocked(Notifications.getExpoPushTokenAsync)
      .mockResolvedValueOnce({ type: 'expo', data: 'ExponentPushToken[abc]' });
    expect(await pushToken()).toBe('ExponentPushToken[abc]');
    expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: 'eas-project' });

    // No FCM credentials yet on Android (GAP-MOD03-106): the platform refuses.
    jest.mocked(Notifications.getExpoPushTokenAsync).mockRejectedValueOnce(new Error('no FCM'));
    expect(await pushToken()).toBeNull();

    mockExtra.current = {};
    expect(await pushToken()).toBeNull();
    expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledTimes(2);
  });
});
