import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

/**
 * Whether the person asked the phone for less motion. Every looping animation reads this and
 * shows a still frame instead (brand guide: reduced motion is always respected). A caller that
 * knows the member's own setting passes it to the component, which then wins over the phone's.
 */
export const useReduceMotion = (): boolean => {
  // Known from the first frame (read when the app started), so nothing moves and then stops;
  // the phone is then asked again and listened to, because the setting can change while open.
  const atStart = useReducedMotion();
  const [reduce, setReduce] = useState(atStart);

  useEffect(() => {
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (live) setReduce(enabled);
    });
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce);
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);

  return reduce;
};
