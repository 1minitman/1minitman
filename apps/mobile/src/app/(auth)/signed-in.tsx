import { LogoRing, Text } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { signInDevice } from '@/lib/auth/device';
import { destinationFor, routeFor } from '@/lib/auth/guards';
import { linkFor } from '@/lib/auth/links';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session';
import { useSignInStore } from '@/stores/sign-in';

/** How long L4 stays before the first screen: the logo ring's one fill (LOGO_RING_LOOP_MS). */
export const SIGNED_IN_HOLD_MS = 1400;

/**
 * L4 Welcome back (MOD-03-MOB-06; board M-L4): the member is signed in; then their first screen
 * opens by status and onboarding step (`destinationFor`), as the entry route does. After a new device
 * was confirmed, the notice names this phone. The board adds the city: the API's answer has no
 * device name or city, so the line is provisional (GAP-MOD03-92, until the API returns them).
 * "Secure your account" appears once PM6 exists (MOD-03-MOB-08).
 */
export default function SignedIn() {
  const t = useTranslate();
  const router = useRouter();
  const name = useSessionStore((state) => state.member?.first_name ?? null);
  const newDevice = useSignInStore((state) => state.newDevice);
  const secure = linkFor('secureAccount');
  const member = useSessionStore((state) => state.member);
  const [device, setDevice] = useState<string | null>(null);

  // The phone as the sign-in described it (`signInDevice`, MOD-01's hook beside device_id).
  useEffect(() => {
    let live = true;
    void (async () => {
      // Until the hook names the phone (MOD-01's device fields), the notice leaves that line out.
      const sent: { device_id: string; device?: { model?: string } } = await signInDevice();
      if (live) setDevice(sent.device?.model ?? null);
    })();
    return () => {
      live = false;
    };
  }, []);

  // Then the member's first screen, chosen as the entry route chooses it.
  useEffect(() => {
    const timer = setTimeout(
      () => router.replace((routeFor(destinationFor(member)) ?? '/specs') as Href),
      SIGNED_IN_HOLD_MS,
    );
    return () => clearTimeout(timer);
  }, [router, member]);

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="signedIn">
      <View className="flex-1 items-center justify-center gap-7">
        <LogoRing size={96} label={t('auth.signedIn.ringLabel')} />
        <View className="gap-2">
          <Text
            variant="h1"
            accessibilityRole="header"
            className="text-center"
            testID="signedIn.title"
          >
            {name ? fillMessage(t('auth.signedIn.title'), { name }) : t('auth.signIn.title')}
          </Text>
          <Text muted className="text-center" accessibilityLiveRegion="polite">
            {t('auth.signedIn.loading')}
          </Text>
        </View>
      </View>
      {newDevice ? (
        <View className="gap-0.5 rounded border border-border p-3.5" testID="signedIn.notice">
          {device ? (
            <Text variant="body-sm" className="font-title">
              {fillMessage(t('auth.signedIn.notice'), { device })}
            </Text>
          ) : null}
          <Text variant="body-sm" muted>
            {t('auth.signedIn.emailed')}
            {secure ? (
              <>
                {' '}
                {t('auth.signedIn.notYou')}{' '}
                <Text
                  variant="body-sm"
                  accessibilityRole="link"
                  className="font-title text-fg"
                  testID="signedIn.notMe"
                  onPress={() => router.push(secure as Href)}
                >
                  {t('auth.signedIn.secure')}
                </Text>
              </>
            ) : null}
          </Text>
        </View>
      ) : null}
    </SafeAreaView>
  );
}
