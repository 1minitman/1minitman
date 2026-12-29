import { useEffect, useRef } from 'react';
import { AccessibilityInfo } from 'react-native';

/**
 * Screen-reader focus (P-1076, TRX-852; 1MM-STD-03 section 7.4 rule 6): focus moves to the title
 * of a new screen or sheet, and returns to the control that opened a sheet when it closes. The
 * move waits for the screen to settle (a navigation animation, a sheet sliding in), or VoiceOver
 * and TalkBack put focus back where they had it.
 */
export const FOCUS_DELAY_MS = 350;

type Focusable = Parameters<typeof AccessibilityInfo.sendAccessibilityEvent>[0];

export const moveFocus = (target: unknown) => {
  if (target) AccessibilityInfo.sendAccessibilityEvent(target as Focusable, 'focus');
};

/**
 * A screen's title: focused once the screen has opened (when `enabled`). Pass the ref to the
 * title's `ref`.
 */
export const useFocusOnMount = <T>(enabled = true) => {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => moveFocus(ref.current), FOCUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [enabled]);
  return ref;
};

/**
 * A sheet's title and its opener, as `[titleRef, openerRef]`: the title is focused when `open`
 * turns true, the opener when it turns false again. Pass them to the sheet's heading and to the
 * control that opens it.
 */
export const useSheetFocus = <T, O>(open: boolean) => {
  const title = useRef<T>(null);
  const opener = useRef<O>(null);
  const before = useRef(open);
  useEffect(() => {
    if (open === before.current) return;
    before.current = open;
    const target = open ? title : opener;
    const timer = setTimeout(() => moveFocus(target.current), FOCUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [open]);
  return [title, opener] as const;
};
