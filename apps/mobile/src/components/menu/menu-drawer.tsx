import { duration, easing, palette } from '@1minitman/tokens';
import { Text, useReduceMotion } from '@1minitman/ui-native';
import { useEffect, useMemo, type ReactNode } from 'react';
import { Modal, Pressable, ScrollView, View } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { appInfo } from '@/lib/app-info';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { useMenuStore } from '@/stores/menu';

/** Width of the drawer on the design board (D3). */
export const MENU_WIDTH = 324;
/** How far the drawer travels as it comes in (D3). */
const ENTER_FROM = -40;
/** The dark layer over the screen behind the drawer: ink at 55% (D3). */
const SCRIM_OPACITY = 0.55;
/** How far the finger goes sideways before it counts as a drag, in points. */
const DRAG_START = 12;
/** A drag to the left this long (points), or this fast (points a second), closes the drawer. */
const CLOSE_DISTANCE = 48;
const CLOSE_VELOCITY = 300;

const [x1, y1, x2, y2] = easing.standard;

export interface MenuDrawerProps {
  /** The member's card at the top (photo, name, status, plan). Its owning modules add it. */
  header?: ReactNode;
  /** `MenuSection`s with `MenuRow`s, added by the modules that own each destination. */
  children?: ReactNode;
  /** Sign out, added by the module that owns the session. */
  footer?: ReactNode;
}

/**
 * D3, the menu drawer: the frame only. It opens over the tabs from the left, on a dark layer
 * that closes it when pressed.
 *
 * It is a modal window, so a screen reader stays inside it while it is open and goes back to
 * the control that opened it when it closes. Reading order: the close control, the member's
 * card, the sections from top to bottom, then the footer.
 *
 * The drawer's own name ("Menu") is on a container, which TalkBack may read and VoiceOver does
 * not; what a screen reader meets first is the close control, which says what this is.
 *
 * It closes four ways: the dark layer, a drag to the left, the Android back button, and the
 * screen reader's escape gesture. With reduced motion it appears in place.
 */
export const MenuDrawer = ({ header, children, footer }: MenuDrawerProps) => {
  const open = useMenuStore((state) => state.open);
  const hide = useMenuStore((state) => state.hide);
  const t = useTranslate();
  const insets = useSafeAreaInsets();
  const still = useReduceMotion();
  // 0 is where the drawer starts from, 1 is in place. While closed it rests at 0 (at 1 with
  // reduced motion), so the first frame after opening is never the drawer already in place.
  const enter = useSharedValue(still ? 1 : 0);

  useEffect(() => {
    if (still) {
      enter.value = 1;
      return;
    }
    if (!open) {
      enter.value = 0;
      return;
    }
    enter.value = withTiming(1, {
      duration: duration.slow,
      easing: Easing.bezier(x1, y1, x2, y2),
    });
  }, [enter, open, still]);

  const panelStyle = useAnimatedStyle(() => ({
    opacity: enter.value,
    transform: [{ translateX: (1 - enter.value) * ENTER_FROM }],
  }));
  const scrimStyle = useAnimatedStyle(() => ({ opacity: enter.value * SCRIM_OPACITY }));

  // A sideways drag that starts on the drawer closes it. It only starts once the finger has
  // gone left, and gives way to an up-and-down move, so the list inside still scrolls.
  const drag = useMemo(
    () =>
      Gesture.Pan()
        .withTestId('menu.drag')
        .activeOffsetX(-DRAG_START)
        .failOffsetY([-DRAG_START, DRAG_START])
        .runOnJS(true)
        .onEnd((event) => {
          if (event.translationX < -CLOSE_DISTANCE || event.velocityX < -CLOSE_VELOCITY) hide();
        }),
    [hide],
  );

  return (
    <Modal
      visible={open}
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={hide}
      testID="menu.modal"
    >
      {/* A modal is its own window: gestures inside it need their own root. */}
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View
          className="flex-1"
          testID="menu"
          accessibilityViewIsModal
          onAccessibilityEscape={hide}
        >
          <Animated.View
            pointerEvents="none"
            className="absolute inset-0"
            style={[{ backgroundColor: palette.ink }, scrimStyle]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('menu.close')}
            testID="menu.scrim"
            onPress={hide}
            className="absolute inset-0"
          />
          <GestureDetector gesture={drag}>
            <Animated.View
              accessibilityLabel={t('menu.title')}
              testID="menu.drawer"
              className="absolute bottom-0 left-0 top-0 border-r border-border bg-bg"
              style={[
                {
                  width: MENU_WIDTH,
                  maxWidth: '100%',
                  paddingTop: insets.top,
                  paddingBottom: insets.bottom,
                },
                panelStyle,
              ]}
            >
              {header ? (
                <View className="border-b border-border px-5 pb-4 pt-3">{header}</View>
              ) : null}
              <ScrollView className="flex-1" contentContainerClassName="pt-1.5">
                {children}
              </ScrollView>
              <View className="min-h-touch flex-row items-center justify-between border-t border-border px-5 pt-3.5">
                <View>{footer}</View>
                <Text
                  variant="caption"
                  className="font-title text-fg-3"
                  style={{ fontVariant: ['tabular-nums'] }}
                  testID="menu.version"
                >
                  {fillMessage(t('menu.version'), { version: appInfo.version })}
                </Text>
              </View>
            </Animated.View>
          </GestureDetector>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
};
