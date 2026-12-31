import '../global.css';
// P-1085: plural rules before any screen formats a count (Hermes has none of its own).
import '@/lib/intl-polyfills';

import { duration } from '@1minitman/tokens';
import { useReduceMotion } from '@1minitman/ui-native';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { LogBox } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { DroppedNotice } from '@/components/dropped-notice';
import { ScreenStack } from '@/components/keyboard-safe';
import { NetworkBanner } from '@/components/network-banner';
import { ReadOnlyGate, VersionGate } from '@/components/ob1/version-gate';
import { StandingGuard } from '@/components/standing/standing-guard';
import { ColdStartGuard } from '@/components/cold-start-guard';
import { PlanActivation } from '@/components/upgrade/plan-activation';
import { StoreIdentity } from '@/components/store-identity';
import { AppProviders } from '@/providers/app-providers';
import { useAppFonts } from '@/providers/fonts';
import { initSentry, withSentry } from '@/lib/sentry';

// Before anything renders, so a crash on the first screen is reported. Off without a DSN.
initSentry();

// In development, React Native 0.88 answers the first warning with an "Open debugger to view
// warnings." toast that sits over the tab bar. Expo hides it in Expo Go and dev-client builds;
// this app is neither, so it is hidden here (warnings still reach the debugger console).
// The ImageBackground warning comes from NativeWind's css-interop remapping every core component
// when it loads; the app never uses ImageBackground. Drop that line when css-interop stops.
LogBox.ignoreLogs([/Open debugger to view warnings/, 'ImageBackground is deprecated']);

void SplashScreen.preventAutoHideAsync();

// Root layout: the ES5 network banner and OB1's read-only banner above every screen, and OB1
// over every screen when the configuration turns a required update or maintenance on (P-0719).
/** A sheet over the screen it opened from (H4 Block, D1F Filters, D2 Status, OB2 Language). */
const SHEET = { presentation: 'formSheet', headerShown: false } as const;

/** tokens.json `motion.reduced.duration`: a transition with reduced motion on is this cross-fade. */
export const REDUCED_TRANSITION_MS = 150;

/** The stack, inside the providers so it knows the member's reduce-motion choice (P-1077). */
const Screens = () => {
  const still = useReduceMotion();
  return (
    <>
      {/* The splash gives way to the first screen with a short fade, never a sideways push. */}
      <Stack
        screenOptions={{
          headerShown: false,
          // P-1077 (1MM-STD-03 section 7.3): with reduced motion every screen cross-fades.
          ...(still ? { animation: 'fade', animationDuration: REDUCED_TRANSITION_MS } : {}),
        }}
      >
        <Stack.Screen name="index" options={{ animation: 'none' }} />
        <Stack.Screen
          name="(tabs)"
          options={{ animation: 'fade', animationDuration: duration.base }}
        />
        {/*
            The sheets are declared here, where the stack presents them (P-0981). Set from inside
            the screen, iOS first showed them full-screen under the status bar, and H4 lost its
            blocked state when the screens beneath it read again.
          */}
        <Stack.Screen name="block/[userId]" options={SHEET} />
        <Stack.Screen name="filters" options={SHEET} />
        <Stack.Screen name="status" options={SHEET} />
        <Stack.Screen name="language" options={SHEET} />
      </Stack>
    </>
  );
};

function RootLayout() {
  const [fontsLoaded, fontError] = useAppFonts();
  const ready = fontsLoaded || Boolean(fontError);

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync();
  }, [ready]);

  if (!ready) return null;

  return (
    <AppProviders>
      <StatusBar style="auto" />
      <NetworkBanner />
      <DroppedNotice />
      <ReadOnlyGate />
      {/* P-1045: a link that starts the app goes through the start-up first. */}
      <ColdStartGuard />
      <StandingGuard />
      <PlanActivation />
      {/* P-1341: the store's buyer is the signed-in member. */}
      <StoreIdentity />
      {/*
        The screens measure the safe area from here, below the banner: when the banner is up it
        already covers the status bar, and a screen must not leave that gap a second time.
      */}
      {/* P-1312: the screens' box records how far down it starts, for KeyboardSafe. */}
      <ScreenStack>
        <SafeAreaProvider>
          <Screens />
          <VersionGate />
        </SafeAreaProvider>
      </ScreenStack>
    </AppProviders>
  );
}

export default withSentry(RootLayout);
