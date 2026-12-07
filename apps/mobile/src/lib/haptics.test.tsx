import { act, renderHook } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import { usePreferencesStore } from '@/stores/preferences';
import { useHaptic } from './haptics';

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Soft: 'soft' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
  selectionAsync: jest.fn(() => Promise.resolve()),
  impactAsync: jest.fn(() => Promise.resolve()),
  notificationAsync: jest.fn(() => Promise.resolve()),
}));

const native = jest.mocked(Haptics);

afterEach(async () => {
  await act(() => usePreferencesStore.getState().reset());
  jest.useRealTimers();
});

describe('useHaptic', () => {
  it('plays the pattern for each tag', async () => {
    const play = async (kind: Parameters<typeof useHaptic>[0]) => {
      const { result } = await renderHook(() => useHaptic(kind));
      result.current();
    };

    await play('selection');
    expect(native.selectionAsync).toHaveBeenCalledTimes(1);
    await play('light');
    expect(native.impactAsync).toHaveBeenLastCalledWith('light');
    await play('medium');
    expect(native.impactAsync).toHaveBeenLastCalledWith('medium');
    await play('success');
    expect(native.notificationAsync).toHaveBeenLastCalledWith('success');
    await play('warning');
    expect(native.notificationAsync).toHaveBeenLastCalledWith('warning');
    await play('error');
    expect(native.notificationAsync).toHaveBeenLastCalledWith('error');
  });

  it('plays two soft taps for double-soft', async () => {
    jest.useFakeTimers();
    const { result } = await renderHook(() => useHaptic('double-soft'));
    result.current();
    await jest.advanceTimersByTimeAsync(200);
    expect(native.impactAsync.mock.calls).toEqual([['soft'], ['soft']]);
  });

  it('does nothing when the member has turned haptics off', async () => {
    await act(() => usePreferencesStore.getState().setHapticsEnabled(false));
    const { result } = await renderHook(() => useHaptic('selection'));
    result.current();
    expect(native.selectionAsync).not.toHaveBeenCalled();
  });

  it('ignores a device that cannot vibrate', async () => {
    native.selectionAsync.mockRejectedValueOnce(new Error('unsupported'));
    const { result } = await renderHook(() => useHaptic('selection'));
    expect(() => result.current()).not.toThrow();
  });
});
