import { ThemeProvider } from '@1minitman/ui-native';
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { session } from '@/lib/auth/session';
import { watchNetwork } from '@/lib/network';
import { createQueryClient, watchAppFocus } from '@/lib/query-client';
import { watchReconnect } from '@/lib/reconnect';
import { clearLocalData } from '@/lib/sign-out';

/** Everything the screens rely on, in one place, so the root layout stays about routing. */
export const AppProviders = ({ children }: { children: ReactNode }) => {
  const [queryClient] = useState(createQueryClient);

  // A session that ends, by sign-out or because the server ended it (a reused refresh token,
  // an expired or revoked session), leaves nothing of the member on the device.
  useEffect(() => {
    session.onSessionEnded(() => clearLocalData(queryClient));
  }, [queryClient]);

  useEffect(() => {
    const stopNetwork = watchNetwork();
    const stopFocus = watchAppFocus();
    const stopReconnect = watchReconnect();
    return () => {
      stopNetwork();
      stopFocus();
      stopReconnect();
    };
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>{children}</ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
};
