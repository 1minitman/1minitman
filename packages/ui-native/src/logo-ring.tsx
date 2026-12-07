import { easing, themes } from '@1minitman/tokens';
import { useEffect, type ComponentProps } from 'react';
import { View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle } from 'react-native-svg';
import { useReduceMotion } from './motion';
import { PairMark, type PairCut } from './pair-mark';
import { useScheme } from './theme';

export type LogoRingSize = 24 | 40 | 64 | 96 | 128;

// Geometry of each size, from the design board (C1; 128 is the splash, A0).
const SIZES: Record<
  LogoRingSize,
  { radius: number; arc: number; mark: number; cut: PairCut; openStroke: number }
> = {
  24: { radius: 10.5, arc: 2, mark: 12, cut: 'tiny', openStroke: 12 },
  40: { radius: 18, arc: 2, mark: 21, cut: 'small', openStroke: 9 },
  64: { radius: 29.5, arc: 2.5, mark: 34, cut: 'regular', openStroke: 7 },
  96: { radius: 45, arc: 3, mark: 51, cut: 'regular', openStroke: 6 },
  128: { radius: 60, arc: 3, mark: 68, cut: 'regular', openStroke: 5 },
};
const TRACK_WIDTH = 2;

/** One loop: the ring fills for 78% of 1.4 s, then fades for the rest (design board C1). */
export const LOGO_RING_LOOP_MS = 1400;
const FILL_SHARE = 0.78;
/** With reduced motion the ring does not move: it stays three-quarters full. */
export const LOGO_RING_STILL = 0.75;

// The brand's standard ease-out, as a function the animation thread can call.
const EASE = Easing.bezier(...easing.standard).factory();

/**
 * The ring at a point of its loop (`at` from 0 to 1): how much of it is drawn and how visible
 * it is. Both parts use the brand's standard ease-out. Runs on the animation thread.
 */
export const logoRingFrame = (at: number): { fill: number; opacity: number } => {
  'worklet';
  if (at < FILL_SHARE) return { fill: EASE(at / FILL_SHARE), opacity: 1 };
  return { fill: 1, opacity: 1 - EASE((at - FILL_SHARE) / (1 - FILL_SHARE)) };
};

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

export interface LogoRingProps {
  size?: LogoRingSize;
  /** `auto` follows the theme; `onInk` and `onPaper` force a tone, for a fixed background. */
  tone?: 'auto' | 'onInk' | 'onPaper';
  /** Unset: the fill loops. 0 to 1: real progress, such as an upload. */
  progress?: number;
  /** What a screen reader announces, already translated, such as "Loading". */
  label: string;
  /** The member's own setting, when known. Unset: the phone's setting decides. */
  reduceMotion?: boolean;
  testID?: string;
}

/**
 * The Pair inside a ring that fills clockwise. Use it while a request blocks the next step
 * (app start, sign-in, an upload, a payment). For content that is loading, use a Skeleton
 * shaped like that content instead.
 */
export const LogoRing = ({
  size = 64,
  tone = 'auto',
  progress,
  label,
  reduceMotion,
  testID,
}: LogoRingProps) => {
  const scheme = useScheme();
  const phoneReducesMotion = useReduceMotion();
  const still = reduceMotion ?? phoneReducesMotion;
  const theme = themes[tone === 'auto' ? scheme : tone === 'onInk' ? 'dark' : 'light'];

  const { radius, arc: arcWidth, mark, cut, openStroke } = SIZES[size];
  const circumference = 2 * Math.PI * radius;
  // A still ring is drawn with plain properties; only the loop runs on the animation thread.
  const fixed = progress === undefined ? (still ? LOGO_RING_STILL : undefined) : clamp(progress);
  const arc = {
    cx: size / 2,
    cy: size / 2,
    r: radius,
    fill: 'none',
    stroke: theme.fg,
    strokeWidth: arcWidth,
    strokeLinecap: 'round',
    strokeDasharray: circumference,
  } as const;

  return (
    <View
      testID={testID}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      accessibilityValue={
        progress === undefined
          ? undefined
          : { min: 0, max: 100, now: Math.round(clamp(progress) * 100) }
      }
      style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}
    >
      <Svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        // The arc starts at twelve o'clock.
        style={{ position: 'absolute', transform: [{ rotate: '-90deg' }] }}
      >
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={theme.border}
          strokeWidth={TRACK_WIDTH}
        />
        {fixed === undefined ? (
          <LoopingArc arc={arc} circumference={circumference} />
        ) : (
          <Circle {...arc} strokeDashoffset={circumference * (1 - fixed)} />
        )}
      </Svg>
      <PairMark height={mark} color={theme.fg} cut={cut} openStroke={openStroke} />
    </View>
  );
};

const LoopingArc = ({
  arc,
  circumference,
}: {
  arc: ComponentProps<typeof Circle>;
  circumference: number;
}) => {
  const at = useSharedValue(0);

  useEffect(() => {
    at.value = withRepeat(
      withTiming(1, { duration: LOGO_RING_LOOP_MS, easing: Easing.linear }),
      -1,
    );
    return () => cancelAnimation(at);
  }, [at]);

  const animatedProps = useAnimatedProps(() => {
    const frame = logoRingFrame(at.value);
    return { strokeDashoffset: circumference * (1 - frame.fill), strokeOpacity: frame.opacity };
  });

  return <AnimatedCircle {...arc} animatedProps={animatedProps} />;
};

const clamp = (value: number) => Math.min(1, Math.max(0, value));
