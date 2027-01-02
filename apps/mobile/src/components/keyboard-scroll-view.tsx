import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type ComponentRef,
  type RefObject,
} from 'react';
import {
  Keyboard,
  ScrollView,
  TextInput,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type ScrollViewProps,
  type View,
} from 'react-native';

import { useReduceMotion } from '@1minitman/ui-native';

/** Room kept between the focused field's bottom and the keyboard (px). */
export const FIELD_CLEARANCE = 24;

export interface KeyboardScrollViewProps extends ScrollViewProps {
  /**
   * Scroll to the end, not just to the field: for a screen whose action (Send) sits under its
   * only field, as D6 (P-1312).
   */
  toEnd?: boolean;
  /**
   * P-1447: a view under the focused field that comes into view with it, such as a form's Save
   * row (PM8): the window then runs from the field's top to this view's bottom. Unset, or not
   * mounted, only the field is brought into view.
   */
  revealRef?: RefObject<ComponentRef<typeof View> | null>;
}

/** Where the window is and where the field is, in the scroll content's coordinates. */
export const scrollTarget = (
  field: { y: number; height: number },
  view: { offset: number; height: number },
  clearance = FIELD_CLEARANCE,
): number | null => {
  const bottom = field.y + field.height + clearance;
  if (bottom > view.offset + view.height) return bottom - view.height;
  if (field.y < view.offset) return Math.max(0, field.y - clearance);
  return null;
};

/**
 * P-1326 (TRX-1100): a ScrollView, inside `KeyboardSafe`, that keeps the focused field in view
 * once the keyboard is up. iOS does not scroll a focused field above the keyboard by itself, and
 * on Android the frame shrinks after the keyboard's event, so it moves on both: when the keyboard
 * comes up and when its frame changes while the keyboard is up. It only ever moves for a field
 * inside it, and does nothing while the keyboard is down. P-1312 did this for D6 alone.
 */
export const KeyboardScrollView = forwardRef<ScrollViewInstance | null, KeyboardScrollViewProps>(
  function KeyboardScrollView(
    { toEnd = false, revealRef, onLayout, onScroll, onContentSizeChange, ...props },
    forwarded,
  ) {
    const still = useReduceMotion();
    const scroller = useRef<ScrollViewInstance>(null);
    useImperativeHandle(forwarded, () => scroller.current as ScrollViewInstance);
    const keyboardUp = useRef(false);
    const offset = useRef(0);
    const height = useRef(0);

    const reveal = useCallback(() => {
      const view = scroller.current;
      const field = TextInput.State.currentlyFocusedInput();
      const inner = view?.getInnerViewRef();
      if (!keyboardUp.current || !view || !field || !inner) return;
      field.measureLayout(
        inner,
        (_x, y, _w, h) => {
          if (toEnd) {
            view.scrollToEnd({ animated: !still });
            return;
          }
          const move = (span: { y: number; height: number }) => {
            const to = scrollTarget(span, { offset: offset.current, height: height.current });
            if (to !== null) view.scrollTo({ y: to, animated: !still });
          };
          const below = revealRef?.current;
          if (!below) {
            move({ y, height: h });
            return;
          }
          below.measureLayout(
            inner,
            (_bx, by, _bw, bh) => move({ y, height: Math.max(h, by + bh - y) }),
            () => move({ y, height: h }),
          );
        },
        // Not inside this scroll view: not ours to move.
        () => undefined,
      );
    }, [toEnd, revealRef, still]);

    useEffect(() => {
      const shown = Keyboard.addListener('keyboardDidShow', () => {
        keyboardUp.current = true;
        reveal();
      });
      const hidden = Keyboard.addListener('keyboardDidHide', () => {
        keyboardUp.current = false;
      });
      return () => {
        shown.remove();
        hidden.remove();
      };
    }, [reveal]);

    return (
      <ScrollView
        ref={scroller}
        scrollEventThrottle={16}
        // P-1447: a tap on a button while the keyboard is up presses it; with the default
        // ('never') the first tap only closed the keyboard, so Save and Send took two taps.
        keyboardShouldPersistTaps="handled"
        {...props}
        onLayout={(event: LayoutChangeEvent) => {
          height.current = event.nativeEvent.layout.height;
          onLayout?.(event);
          reveal();
        }}
        onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
          offset.current = event.nativeEvent.contentOffset.y;
          onScroll?.(event);
        }}
        // A multi-line field grows as it is typed into: keep its new last line in view.
        onContentSizeChange={(width: number, contentHeight: number) => {
          onContentSizeChange?.(width, contentHeight);
          reveal();
        }}
      />
    );
  },
);
