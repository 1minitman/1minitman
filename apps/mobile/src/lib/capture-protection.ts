import {
  disableAppSwitcherProtectionAsync,
  enableAppSwitcherProtectionAsync,
  usePreventScreenCapture,
} from 'expo-screen-capture';
import { useEffect, useId } from 'react';
import { Platform } from 'react-native';

/**
 * Screen-capture protection on the payment screens (P-1044, TRX-820; 1MM-STD-12 section 3.4 and
 * TRX-014, Applied: "on iOS as well as Android on the liveness and payment screens"). While such
 * a screen is mounted:
 *
 * - screenshots and recordings are blocked (Android's FLAG_SECURE; on iOS the content is hidden
 *   from a capture);
 * - on iOS the app-switcher snapshot is blurred.
 *
 * Several payment screens can be mounted at once (BL1 under BL5): the app-switcher cover stays
 * on until the last of them goes. A device that cannot do either still shows the screen.
 */
let covered = 0;

export const useCaptureProtection = (key: string) => {
  // One tag per mounted screen: expo-screen-capture keeps its tags in a Set and allows capture
  // again once it is empty, so a shared tag would let BL5's unmount lift BL1's protection
  // beneath it (reviewer, #1034).
  usePreventScreenCapture(`${key}:${useId()}`);
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    covered += 1;
    if (covered === 1) void enableAppSwitcherProtectionAsync().catch(() => undefined);
    return () => {
      covered -= 1;
      if (covered === 0) void disableAppSwitcherProtectionAsync().catch(() => undefined);
    };
  }, []);
};
