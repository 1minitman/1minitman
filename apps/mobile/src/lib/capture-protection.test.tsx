import { renderHook } from '@testing-library/react-native';
import { Platform } from 'react-native';
import { useCaptureProtection } from './capture-protection';

// P-1044 (TRX-820): the payment screens' capture protection, through expo-screen-capture's own
// JavaScript (its tag Set) over a stand-in native module.
jest.mock('expo-screen-capture/build/ExpoScreenCapture', () => ({
  __esModule: true,
  default: {
    preventScreenCapture: jest.fn(() => Promise.resolve()),
    allowScreenCapture: jest.fn(() => Promise.resolve()),
    enableAppSwitcherProtection: jest.fn(() => Promise.resolve()),
    disableAppSwitcherProtection: jest.fn(() => Promise.resolve()),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  },
}));
const mockNative = jest.requireMock<{
  default: Record<
    | 'preventScreenCapture'
    | 'allowScreenCapture'
    | 'enableAppSwitcherProtection'
    | 'disableAppSwitcherProtection',
    jest.Mock
  >;
}>('expo-screen-capture/build/ExpoScreenCapture').default;

const os = Platform.OS;
afterEach(() => {
  Platform.OS = os;
  jest.clearAllMocks();
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('blocks capture while a payment screen is mounted, and allows it once it is gone', async () => {
  const screen = await renderHook(() => useCaptureProtection('payment'));
  await settle();
  expect(mockNative.preventScreenCapture).toHaveBeenCalledTimes(1);
  await screen.unmount();
  await settle();
  expect(mockNative.allowScreenCapture).toHaveBeenCalledTimes(1);
});

test('two payment screens stacked (BL1 under BL5): closing BL5 keeps BL1 protected', async () => {
  const hub = await renderHook(() => useCaptureProtection('payment'));
  const grace = await renderHook(() => useCaptureProtection('payment'));
  await settle();
  await grace.unmount();
  await settle();
  expect(mockNative.allowScreenCapture).not.toHaveBeenCalled();
  await hub.unmount();
  await settle();
  expect(mockNative.allowScreenCapture).toHaveBeenCalledTimes(1);
});

test('iOS: the app-switcher cover stays on until the last payment screen goes', async () => {
  Platform.OS = 'ios';
  const first = await renderHook(() => useCaptureProtection('payment'));
  const second = await renderHook(() => useCaptureProtection('payment'));
  await settle();
  expect(mockNative.enableAppSwitcherProtection).toHaveBeenCalledTimes(1);
  await second.unmount();
  await settle();
  expect(mockNative.disableAppSwitcherProtection).not.toHaveBeenCalled();
  await first.unmount();
  await settle();
  expect(mockNative.disableAppSwitcherProtection).toHaveBeenCalledTimes(1);
});

test('Android: no app-switcher call (FLAG_SECURE covers the snapshot)', async () => {
  Platform.OS = 'android';
  const hook = await renderHook(() => useCaptureProtection('payment'));
  await hook.unmount();
  await settle();
  expect(mockNative.enableAppSwitcherProtection).not.toHaveBeenCalled();
});
