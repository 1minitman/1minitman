import { act, render, screen } from '@testing-library/react-native';
import * as ReactNative from 'react-native';
import { getAnimatedStyle } from 'react-native-reanimated';
import { StyleSheet } from 'react-native';
import { Skeleton, SKELETON_DELAY_MS, SKELETON_PULSE_MS } from './skeleton';

const opacity = () =>
  (
    StyleSheet.flatten(screen.getByTestId('row', { includeHiddenElements: true }).props.style) as {
      opacity?: number;
    }
  ).opacity;

// The library types this helper for the web, where it takes nothing; on native it reads an element.
const animatedStyle = getAnimatedStyle as unknown as (element: unknown) => { opacity: number };

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(ReactNative.AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('Skeleton', () => {
  it('holds its place but stays invisible for the first 300 ms, so a fast load does not flash', async () => {
    await render(<Skeleton className="h-3 w-24" testID="row" reduceMotion />);
    const block = screen.getByTestId('row', { includeHiddenElements: true });
    expect(block.props.className).toContain('h-3 w-24');
    expect(block.props.className).toContain('bg-sunken');
    expect(opacity()).toBe(0);

    await act(() => jest.advanceTimersByTime(SKELETON_DELAY_MS - 1));
    expect(opacity()).toBe(0);

    await act(() => jest.advanceTimersByTime(1));
    expect(opacity()).toBe(1);
  });

  it('shows at once inside a parent that has already waited', async () => {
    await render(<Skeleton delayMs={0} testID="row" reduceMotion />);
    expect(opacity()).toBe(1);
  });

  it('is skipped by screen readers', async () => {
    await render(<Skeleton delayMs={0} testID="row" />);
    expect(screen.queryByTestId('row')).toBeNull();
    const block = screen.getByTestId('row', { includeHiddenElements: true });
    expect(block.props.accessibilityElementsHidden).toBe(true);
    expect(block.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  it('pulses once shown, and stops pulsing when the phone asks for less motion', async () => {
    const view = await render(<Skeleton delayMs={0} testID="row" />);
    await act(() => jest.advanceTimersByTime(SKELETON_PULSE_MS / 4));
    const pulsing = screen.getByTestId('row', { includeHiddenElements: true });
    expect(animatedStyle(pulsing).opacity).toBeLessThan(1);
    await view.unmount();

    jest.spyOn(ReactNative.AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    await render(<Skeleton delayMs={0} testID="row" />);
    await act(() => jest.advanceTimersByTime(1));
    expect(opacity()).toBe(1);
  });

  it('does not show after it has gone', async () => {
    const view = await render(<Skeleton testID="row" />);
    await view.unmount();
    await act(() => jest.advanceTimersByTime(SKELETON_DELAY_MS));
    expect(screen.queryByTestId('row', { includeHiddenElements: true })).toBeNull();
  });
});
