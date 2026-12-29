import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';

/**
 * P-1249 (TRX-1023): whether the software keyboard is up. iOS says so before it moves (`will`),
 * Android only after (`did`).
 */
export const useKeyboardShown = (): boolean => {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const show = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hide = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const subscriptions = [
      Keyboard.addListener(show, () => setShown(true)),
      Keyboard.addListener(hide, () => setShown(false)),
    ];
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, []);
  return shown;
};
