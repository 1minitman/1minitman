import { ThemeProvider } from '@1minitman/ui-native';
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { session } from '@/lib/auth/session';
import { useCatalogueSync } from '@/lib/catalogue-sync';
import { useConfigRefresh } from '@/lib/config';
import { registerChatSender } from '@/lib/chat-outbox';
import { registerReactionSender } from '@/lib/discovery';
import { registerHelpSenders } from '@/lib/help';
import { registerLocaleSender } from '@/lib/language';
import { watchNetwork } from '@/lib/network';
import { createQueryClient, watchAppFocus } from '@/lib/query-client';
import { watchReconnect } from '@/lib/reconnect';
import { clearLocalData } from '@/lib/sign-out';
import { registerStatusSender } from '@/lib/status';
import { registerSupportSender } from '@/lib/support';

/** Keeps the configuration and the published copy fresh (MOD-02-MOB-01, P-0714). */
const ConfigKeeper = () => {
  useConfigRefresh();
  useCatalogueSync();
  return null;
};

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
    // D1's reactions kept offline are sent by their module's sender (P-0676).
    const stopReactions = registerReactionSender();
    // H1's feedback and H1A's vote (P-0718).
    const stopHelp = registerHelpSenders();
    // OB2's language choice for `users.locale` (P-0733).
    const stopLocale = registerLocaleSender();
    // D2's status saved offline (P-0716).
    const stopStatus = registerStatusSender();
    // D9's text written offline (ES6, P-0883).
    const stopChat = registerChatSender();
    // H1B's messages to support (P-0878).
    const stopSupport = registerSupportSender();
    return () => {
      stopNetwork();
      stopFocus();
      stopReconnect();
      stopReactions();
      stopHelp();
      stopLocale();
      stopStatus();
      stopChat();
      stopSupport();
    };
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <ConfigKeeper />
          <ThemeProvider>{children}</ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
};
