import { themes } from '@1minitman/tokens';
import { act, render, screen } from '@testing-library/react-native';
import * as ReactNative from 'react-native';
import { processColor } from 'react-native';
import { LOGO_RING_LOOP_MS, LogoRing, logoRingFrame } from './logo-ring';
import { nodesOfType } from './test-tree';

const circles = () => nodesOfType('RNSVGCircle');
/** The moving arc is the second circle of the ring: [track, arc, solid head, open head]. */
const arc = () =>
  circles()[1]!.props as {
    strokeDashoffset: number | null;
    strokeOpacity: number;
    r: number;
    stroke: { payload: number };
  };
const circumference = (radius: number) => 2 * Math.PI * radius;

const phoneReducesMotion = (enabled: boolean) =>
  jest.spyOn(ReactNative.AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(enabled);

beforeEach(() => {
  jest.useFakeTimers();
  phoneReducesMotion(false);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('LogoRing', () => {
  it('announces its label politely as a progress indicator', async () => {
    await render(<LogoRing label="Signing you in" testID="ring" />);
    const ring = screen.getByTestId('ring');
    expect(ring.props.accessibilityRole).toBe('progressbar');
    expect(ring.props.accessibilityLabel).toBe('Signing you in');
    expect(ring.props.accessibilityLiveRegion).toBe('polite');
    expect(ring.props.accessibilityValue).toBeUndefined();
  });

  it('starts empty and loops when nothing asks for stillness', async () => {
    await render(<LogoRing label="Loading" />);
    expect(arc().strokeDashoffset).toBeCloseTo(circumference(29.5), 5);
    expect(arc().strokeOpacity).toBe(1);
  });

  it('stays still at three-quarters when the member asked for less motion', async () => {
    await render(<LogoRing label="Loading" reduceMotion />);
    const still = circumference(29.5) * 0.25;
    expect(arc().strokeDashoffset).toBeCloseTo(still, 5);
    await act(() => jest.advanceTimersByTime(LOGO_RING_LOOP_MS));
    expect(arc().strokeDashoffset).toBeCloseTo(still, 5);
  });

  it('stays still when the phone asks for less motion, and the member setting wins over it', async () => {
    phoneReducesMotion(true);
    const still = circumference(29.5) * 0.25;

    const first = await render(<LogoRing label="Loading" />);
    await act(() => jest.advanceTimersByTime(1));
    expect(arc().strokeDashoffset).toBeCloseTo(still, 5);
    await first.unmount();

    await render(<LogoRing label="Loading" reduceMotion={false} />);
    await act(() => jest.advanceTimersByTime(1));
    expect(arc().strokeDashoffset).toBeCloseTo(circumference(29.5), 5);
  });

  it('shows real progress when given one, and never more than the whole ring', async () => {
    const view = await render(<LogoRing label="Uploading" progress={0.4} testID="ring" />);
    expect(arc().strokeDashoffset).toBeCloseTo(circumference(29.5) * 0.6, 5);
    expect(screen.getByTestId('ring').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 40,
    });

    await view.rerender(<LogoRing label="Uploading" progress={7} testID="ring" />);
    // A full ring has no gap; the drawing library sends no offset at all for zero.
    expect(arc().strokeDashoffset ?? 0).toBe(0);
    expect(screen.getByTestId('ring').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 100,
    });

    await view.rerender(<LogoRing label="Uploading" progress={-1} testID="ring" />);
    expect(arc().strokeDashoffset).toBeCloseTo(circumference(29.5), 5);
  });

  it.each([
    [24, 10.5, 20, 13],
    [40, 18, 18, 14],
    [64, 29.5, 17, 14.5],
    [96, 45, 17, 14.5],
    [128, 60, 17, 14.5],
  ] as const)(
    'at %i px uses the ring and the cut of the Pair drawn for that size',
    async (size, radius, solidHead, openHead) => {
      await render(<LogoRing label="Loading" size={size} reduceMotion />);
      expect(circles().map((circle) => circle.props.r)).toEqual([
        radius,
        radius,
        solidHead,
        openHead,
      ]);
    },
  );

  it('follows the theme, unless a tone is forced for a fixed background', async () => {
    jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');
    const view = await render(<LogoRing label="Loading" reduceMotion />);
    expect(arc().stroke.payload).toBe(processColor(themes.dark.fg));

    await view.rerender(<LogoRing label="Loading" reduceMotion tone="onPaper" />);
    expect(arc().stroke.payload).toBe(processColor(themes.light.fg));

    jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('light');
    await view.rerender(<LogoRing label="Loading" reduceMotion tone="onInk" />);
    expect(arc().stroke.payload).toBe(processColor(themes.dark.fg));
  });
});

describe('logoRingFrame', () => {
  it('starts empty and fully visible', () => {
    expect(logoRingFrame(0)).toEqual({ fill: 0, opacity: 1 });
  });

  it('fills during the first 78% of the loop, fast at first (ease-out)', () => {
    const early = logoRingFrame(0.2);
    const late = logoRingFrame(0.6);
    expect(early.fill).toBeGreaterThan(0.5);
    expect(late.fill).toBeGreaterThan(early.fill);
    expect(late.fill).toBeLessThan(1);
    expect(early.opacity).toBe(1);
    expect(late.opacity).toBe(1);
  });

  it('is full at 78%, then fades out by the end of the loop', () => {
    expect(logoRingFrame(0.78).fill).toBe(1);
    expect(logoRingFrame(0.78).opacity).toBeCloseTo(1, 5);
    expect(logoRingFrame(0.9).opacity).toBeLessThan(0.5);
    expect(logoRingFrame(1).fill).toBe(1);
    expect(logoRingFrame(1).opacity).toBeCloseTo(0, 5);
  });
});
