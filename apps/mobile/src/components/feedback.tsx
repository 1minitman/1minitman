import { Text } from '@1minitman/ui-native';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

// Announcing errors and changes of state to screen readers, shared by the member app's auth
// screens (sign-up MOD-03-MOB-03, sign-in MOD-03-MOB-06; reviews of #358 and #360).

/**
 * Says a new error on iOS, which has no live regions and does not speak `alert` (as the network
 * banner and `TextField` do). Android reads the assertive live region the text sits in, so
 * nothing is announced by hand there. Fires when the text appears or changes, never again for
 * the same text.
 */
export const useAnnounce = (text: string | null) => {
  useEffect(() => {
    if (text && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(text);
  }, [text]);
};

/**
 * Says a change of state that sits in no live region (a countdown that has ended), on both
 * platforms, once when the text appears or changes. Nothing is said for the first render: the
 * screen was read when it opened.
 */
export const useAnnounceChange = (text: string | null) => {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (text) AccessibilityInfo.announceForAccessibility(text);
  }, [text]);
};

/**
 * An error or refusal: role alert and an assertive live region (Android), announced through
 * `useAnnounce` (iOS). Every error a screen shows outside a `TextField` uses this.
 */
export const ErrorText = ({
  children,
  className = 'text-error',
  testID,
}: {
  children: string;
  /** The colour: the error colour unless the text sits in a box that already says it. */
  className?: string;
  testID: string;
}) => {
  // The live-region Text says it on iOS too (P-1076: the kit's Text announces itself there).
  return (
    <Text
      variant="body-sm"
      accessibilityRole="alert"
      accessibilityLiveRegion="assertive"
      className={className}
      testID={testID}
    >
      {children}
    </Text>
  );
};
