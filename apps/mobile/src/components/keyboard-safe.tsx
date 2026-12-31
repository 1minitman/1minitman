import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, View, type PlatformOSType } from 'react-native';
import { create } from 'zustand';

/**
 * How a screen makes room for the keyboard, on both platforms (P-0964). Android used to be left to
 * the activity's `adjustResize`, which edge-to-edge (Expo SDK 58, Android 15+) no longer honours:
 * the keyboard covered every composer and its Send button. With `padding` on both, the view pads
 * its bottom by the keyboard's height itself.
 */
export const keyboardBehavior = (os: PlatformOSType): 'padding' | undefined =>
  os === 'ios' || os === 'android' ? 'padding' : undefined;

/**
 * P-1312 (TRX-1086): how far down the window the screens start. The offline banner (ES5) and the
 * dropped-message notice sit above the screens in the root layout and push them down. React
 * Native's KeyboardAvoidingView reckons the keyboard's overlap from its own frame within its
 * parent, not within the window, so without this every composer was that much too low: with the
 * banner up, D9's text field and Send were under the keyboard on Android (found by P-1229).
 */
export const useScreensTop = create<{ top: number }>()(() => ({ top: 0 }));

/** The screens' box in the root layout: it records where it starts whenever that changes. */
export const ScreenStack = ({ children }: { children: ReactNode }) => (
  <View
    style={{ flex: 1 }}
    testID="screen-stack"
    onLayout={(event) => useScreensTop.setState({ top: event.nativeEvent.layout.y })}
  >
    {children}
  </View>
);

/**
 * A screen body that keeps its inputs and buttons above the keyboard. Whatever sits above the
 * screens (`useScreensTop`) is added to `offset` by itself.
 */
export const KeyboardSafe = ({
  children,
  className = 'flex-1',
  offset = 0,
  testID,
}: {
  children: ReactNode;
  className?: string;
  /** Height of anything above this view that the keyboard's frame does not include. */
  offset?: number;
  testID?: string;
}) => {
  const screensTop = useScreensTop((state) => state.top);
  return (
    <KeyboardAvoidingView
      className={className}
      behavior={keyboardBehavior(Platform.OS)}
      keyboardVerticalOffset={offset + screensTop}
      testID={testID}
    >
      {children}
    </KeyboardAvoidingView>
  );
};
