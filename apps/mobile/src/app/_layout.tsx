import '../global.css';

import { duration } from '@1minitman/tokens';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { NetworkBanner } from '@/components/network-banner';
import { AppProviders } from '@/providers/app-providers';
import { useAppFonts } from '@/providers/fonts';
import { initSentry, withSentry } from '@/lib/sentry';

// Before anything renders, so a crash on the first screen is reported. Off without a DSN.
initSentry();

void SplashScreen.preventAutoHideAsync();

// Root layout: the ES5 network banner above every screen. The OB1 version gate is MOD-02's.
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
      {/*
        The screens measure the safe area from here, below the banner: when the banner is up it
        already covers the status bar, and a screen must not leave that gap a second time.
      */}
      <SafeAreaProvider>
        {/* The splash gives way to the first screen with a short fade, never a sideways push. */}
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="index" options={{ animation: 'none' }} />
          <Stack.Screen
            name="(tabs)"
            options={{ animation: 'fade', animationDuration: duration.base }}
          />
        </Stack>
      </SafeAreaProvider>
    </AppProviders>
  );
}

export default withSentry(RootLayout);
