import { useEffect, useState } from 'react';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { useReduceMotion } from './motion';

/** Skeletons appear only after this long, so a fast load does not flash (Technical Reference 5.3). */
export const SKELETON_DELAY_MS = 300;
/** One pulse, there and back (design board C1). */
export const SKELETON_PULSE_MS = 1200;
const DIM = 0.5;

export interface SkeletonProps {
  /** Size and corner classes, so the block has the shape of what it stands for. */
  className?: string;
  /** Wait before showing. Pass 0 inside a parent that has already waited. */
  delayMs?: number;
  /** The member's own setting, when known. Unset: the phone's setting decides. */
  reduceMotion?: boolean;
  testID?: string;
}

/**
 * A placeholder with the shape of the content it replaces (a card, a chat row). It keeps its
 * place in the layout from the start, is invisible for the first 300 ms, then pulses; with
 * reduced motion it is shown still. Screen readers skip it: the list announces that it loads.
 */
export const Skeleton = ({
  className = '',
  delayMs = SKELETON_DELAY_MS,
  reduceMotion,
  testID,
}: SkeletonProps) => {
  const [shown, setShown] = useState(delayMs <= 0);
  const phoneReducesMotion = useReduceMotion();
  const still = reduceMotion ?? phoneReducesMotion;
  const pulse = useSharedValue(1);
  const pulsing = shown && !still;

  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  useEffect(() => {
    if (!pulsing) return;
    pulse.value = 1;
    pulse.value = withRepeat(withTiming(DIM, { duration: SKELETON_PULSE_MS / 2 }), -1, true);
    return () => cancelAnimation(pulse);
  }, [pulse, pulsing]);

  const pulseStyle = useAnimatedStyle(() => ({ opacity: pulse.value }));

  return (
    <Animated.View
      testID={testID}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className={`rounded-sm bg-sunken ${className}`}
      // Hidden while it waits, pulsing once shown, and plainly visible when motion is reduced.
      style={pulsing ? pulseStyle : { opacity: shown ? 1 : 0 }}
    />
  );
};
