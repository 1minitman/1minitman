import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import type * as Reanimated from 'react-native-reanimated';
import { useReducedMotion } from 'react-native-reanimated';
import { useReduceMotion } from './motion';

jest.mock('react-native-reanimated', () => ({
  ...jest.requireActual<typeof Reanimated>('react-native-reanimated'),
  useReducedMotion: jest.fn(() => false),
}));

afterEach(() => jest.restoreAllMocks());

describe('useReduceMotion', () => {
  it('reads the phone setting, follows a change, and stops listening when it goes', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    const remove = jest.fn();
    let onChange: (enabled: boolean) => void = () => {};
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((_event, handler) => {
      onChange = handler as (enabled: boolean) => void;
      return { remove } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>;
    });

    const hook = await renderHook(() => useReduceMotion());
    expect(hook.result.current).toBe(true);

    await act(() => onChange(false));
    expect(hook.result.current).toBe(false);

    await hook.unmount();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('ignores an answer that arrives after it has gone', async () => {
    let answer: (enabled: boolean) => void = () => {};
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    const hook = await renderHook(() => useReduceMotion());
    await hook.unmount();
    await act(async () => answer(true));
    expect(hook.result.current).toBe(false);
  });

  it('knows from the first frame when the phone already asked for less motion', async () => {
    jest.mocked(useReducedMotion).mockReturnValue(true);
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockReturnValue(new Promise<boolean>(() => {}));
    const seen: boolean[] = [];
    await renderHook(() => {
      const value = useReduceMotion();
      seen.push(value);
      return value;
    });
    expect(seen[0]).toBe(true);
    expect(seen).not.toContain(false);
  });
});
