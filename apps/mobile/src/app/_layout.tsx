import '../global.css';

import { duration } from '@1minitman/tokens';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { AppProviders } from '@/providers/app-providers';
import { useAppFonts } from '@/providers/fonts';
import { initSentry, withSentry } from '@/lib/sentry';

// Before anything renders, so a crash on the first screen is reported. Off without a DSN.
initSentry();

void SplashScreen.preventAutoHideAsync();

// Root layout. Gates that belong here as they are built: OB1 version gate, ES5 network banner.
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
      {/* The splash gives way to the first screen with a short fade, never a sideways push. */}
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" options={{ animation: 'none' }} />
        <Stack.Screen
          name="(tabs)"
          options={{ animation: 'fade', animationDuration: duration.base }}
        />
      </Stack>
    </AppProviders>
  );
}

export default withSentry(RootLayout);
