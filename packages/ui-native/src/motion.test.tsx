import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import type * as Reanimated from 'react-native-reanimated';
import { useReducedMotion } from 'react-native-reanimated';
import type { ReactNode } from 'react';
import { ReduceMotionProvider, useReduceMotion } from './motion';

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

describe("the member's own choice (user_settings.reduce_motion, P-1077)", () => {
  const withMember =
    (value: boolean | null) =>
    ({ children }: { children: ReactNode }) => (
      <ReduceMotionProvider value={value}>{children}</ReduceMotionProvider>
    );
  const phone = (enabled: boolean) => {
    jest.mocked(useReducedMotion).mockReturnValue(enabled);
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(enabled);
  };

  it('true wins over a phone that moves', async () => {
    phone(false);
    const hook = await renderHook(() => useReduceMotion(), { wrapper: withMember(true) });
    expect(hook.result.current).toBe(true);
  });

  it('false wins over a phone set to reduce motion', async () => {
    phone(true);
    const hook = await renderHook(() => useReduceMotion(), { wrapper: withMember(false) });
    expect(hook.result.current).toBe(false);
  });

  it('null follows the phone', async () => {
    phone(true);
    const hook = await renderHook(() => useReduceMotion(), { wrapper: withMember(null) });
    expect(hook.result.current).toBe(true);
  });
});
