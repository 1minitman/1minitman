import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, type PlatformOSType } from 'react-native';

/**
 * How a screen makes room for the keyboard, on both platforms (P-0964). Android used to be left to
 * the activity's `adjustResize`, which edge-to-edge (Expo SDK 58, Android 15+) no longer honours:
 * the keyboard covered every composer and its Send button. With `padding` on both, the view pads
 * its bottom by the keyboard's height itself.
 */
export const keyboardBehavior = (os: PlatformOSType): 'padding' | undefined =>
  os === 'ios' || os === 'android' ? 'padding' : undefined;

/** A screen body that keeps its inputs and buttons above the keyboard. */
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
}) => (
  <KeyboardAvoidingView
    className={className}
    behavior={keyboardBehavior(Platform.OS)}
    keyboardVerticalOffset={offset}
    testID={testID}
  >
    {children}
  </KeyboardAvoidingView>
);
