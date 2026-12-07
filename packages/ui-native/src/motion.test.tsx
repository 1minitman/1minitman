import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { useReduceMotion } from './motion';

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
});
