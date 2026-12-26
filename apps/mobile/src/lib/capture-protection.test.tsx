import { renderHook } from '@testing-library/react-native';
import {
  disableAppSwitcherProtectionAsync,
  enableAppSwitcherProtectionAsync,
  usePreventScreenCapture,
} from 'expo-screen-capture';
import { Platform } from 'react-native';
import { useCaptureProtection } from './capture-protection';

// P-1044 (TRX-820): the payment screens' capture protection.
jest.mock('expo-screen-capture', () => ({
  usePreventScreenCapture: jest.fn(),
  enableAppSwitcherProtectionAsync: jest.fn(() => Promise.resolve()),
  disableAppSwitcherProtectionAsync: jest.fn(() => Promise.resolve()),
}));

const os = Platform.OS;
afterEach(() => {
  Platform.OS = os;
  jest.clearAllMocks();
});

test('blocks screenshots and recordings while the screen is mounted', async () => {
  await renderHook(() => useCaptureProtection('payment'));
  expect(usePreventScreenCapture).toHaveBeenCalledWith('payment');
});

test('iOS: the app-switcher cover stays on until the last payment screen goes', async () => {
  Platform.OS = 'ios';
  const first = await renderHook(() => useCaptureProtection('payment'));
  const second = await renderHook(() => useCaptureProtection('payment'));
  expect(enableAppSwitcherProtectionAsync).toHaveBeenCalledTimes(1);
  await second.unmount();
  expect(disableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
  await first.unmount();
  expect(disableAppSwitcherProtectionAsync).toHaveBeenCalledTimes(1);
});

test('Android: FLAG_SECURE alone (no app-switcher call)', async () => {
  Platform.OS = 'android';
  const hook = await renderHook(() => useCaptureProtection('payment'));
  await hook.unmount();
  expect(enableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
  expect(disableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
});
