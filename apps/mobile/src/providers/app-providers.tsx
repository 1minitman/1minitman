import { ReduceMotionProvider, ThemeProvider } from '@1minitman/ui-native';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { onFreshMe } from '@/lib/auth/restored-me';
import { onStandingRefused, session } from '@/lib/auth/session';
import { SETTINGS_KEY, settingsCalls } from '@/lib/settings';
import { useSessionStore } from '@/stores/session';
import { useCatalogueSync } from '@/lib/catalogue-sync';
import { useConfigRefresh } from '@/lib/config';
import { registerChatSender } from '@/lib/chat-outbox';
import { registerReactionSender } from '@/lib/discovery';
import { registerHelpSenders } from '@/lib/help';
import { registerLocaleSender } from '@/lib/language';
import { watchNetwork } from '@/lib/network';
import { createQueryClient, watchAppFocus } from '@/lib/query-client';
import { refreshStanding } from '@/lib/query-families';
import { watchReconnect } from '@/lib/reconnect';
import { ME_KEY } from '@/lib/settings';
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
/**
 * The member's reduce-motion choice over the phone's (1MM-STD-03 section 7.3, P-1077): read with
 * their settings once someone is signed in; until then, and while it is null, the phone decides.
 */
export const MemberMotion = ({ children }: { children: ReactNode }) => {
  const signedIn = useSessionStore((state) => state.member !== null);
  const settings = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: settingsCalls.settings,
    enabled: signedIn,
  });
  const value = signedIn ? (settings.data?.reduce_motion ?? null) : null;
  return <ReduceMotionProvider value={value}>{children}</ReduceMotionProvider>;
};

export const AppProviders = ({ children }: { children: ReactNode }) => {
  const [queryClient] = useState(createQueryClient);

  // A session that ends, by sign-out or because the server ended it (a reused refresh token,
  // an expired or revoked session), leaves nothing of the member on the device.
  useEffect(() => {
    session.onSessionEnded(() => clearLocalData(queryClient));
  }, [queryClient]);

  // P-1101: the `/v1/me` the session read at start-up goes into the cache the badges read.
  useEffect(
    () => onFreshMe((me, at) => queryClient.setQueryData(ME_KEY, me, { updatedAt: at })),
    [queryClient],
  );

  // P-1102: a 403 `suspended` or 409 `deletion_state` refetches the status and entitlements now,
  // however fresh they were (P-1012, X4).
  useEffect(() => onStandingRefused(() => void refreshStanding(queryClient)), [queryClient]);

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
          <ThemeProvider>
            <MemberMotion>{children}</MemberMotion>
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
};
