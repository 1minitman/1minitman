import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { AccessibilityInfo } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

/**
 * Whether the person asked the phone for less motion. Every looping animation reads this and
 * shows a still frame instead (brand guide: reduced motion is always respected). A caller that
 * knows the member's own setting passes it to the component, which then wins over the phone's.
 */
/**
 * The member's own choice (`user_settings.reduce_motion`, 1MM-STD-03 section 7.3; P-1077): true or
 * false overrides the phone, null follows it. The app provides it once the member is known.
 */
const MemberReduceMotion = createContext<boolean | null>(null);

export const ReduceMotionProvider = ({
  value,
  children,
}: {
  value: boolean | null;
  children: ReactNode;
}) => createElement(MemberReduceMotion.Provider, { value }, children);

export const useReduceMotion = (): boolean => {
  const member = useContext(MemberReduceMotion);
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

  return member ?? reduce;
};
