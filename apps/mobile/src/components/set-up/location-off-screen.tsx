import type { MessageKey } from '@1minitman/i18n';
import { size } from '@1minitman/tokens';
import { Button, Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useRouter } from 'expo-router';
import { Linking, Platform, Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslate } from '@/lib/i18n';
import { setUpLinkFor } from '@/lib/sign-up/setup-links';

/**
 * Why OB3 shows (M-OB3 board): the member said no at C6 (`denied`), turned location off later
 * (`off`), or shares only an approximate location (`approximate`).
 */
export type LocationOffCause = 'denied' | 'off' | 'approximate';

export const locationOffCause = (value: unknown): LocationOffCause =>
  value === 'off' || value === 'approximate' ? value : 'denied';

/** The numbered steps to turn location back on, as the board words them per platform. */
export const settingsSteps = (ios: boolean, approximate: boolean): MessageKey[] =>
  ios
    ? [
        'auth.setUp.locationOff.step.iosOpen',
        'auth.setUp.locationOff.step.iosLocation',
        approximate
          ? 'auth.setUp.locationOff.step.iosPrecise'
          : 'auth.setUp.locationOff.step.iosWhileUsing',
      ]
    : [
        'auth.setUp.locationOff.step.androidOpen',
        'auth.setUp.locationOff.step.androidLocation',
        approximate
          ? 'auth.setUp.locationOff.step.androidPrecise'
          : 'auth.setUp.locationOff.step.androidWhileUsing',
      ];

/** Where Back goes when location was turned off later: home (D1). */
export const HOME_ROUTE = '/specs';

/**
 * OB3 · Location is off (M-OB3 board, MOD-03-MOB-05), an edge of the set-up flow. The overline,
 * title and body follow the cause; the numbered steps follow the platform; "Open settings"
 * opens this app's page in the system settings. "Use my city instead" (or "Keep approximate")
 * goes to C6 once C6 is in the link map; opened from C6 (cause `denied`, P-1192) it goes back to
 * C6's city search. Back goes home when location was turned off later, and
 * back to C6 otherwise.
 */
export const LocationOffScreen = ({
  cause,
  platform = Platform.OS,
  openSettings = () => Linking.openSettings(),
}: {
  cause: LocationOffCause;
  platform?: string;
  openSettings?: () => Promise<void>;
}) => {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const ios = platform === 'ios';
  const approximate = cause === 'approximate';
  const city = setUpLinkFor('location');
  const steps = settingsSteps(ios, approximate);

  const back = () => {
    if (cause === 'off' || !router.canGoBack()) router.replace(HOME_ROUTE);
    else router.back();
  };

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="location.off">
      <View className="h-touch flex-row items-center">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('auth.back')}
          onPress={back}
          className="h-touch min-w-touch items-center justify-center"
          testID="nav.back"
        >
          <Feather name="chevron-left" size={size.icon} color={fg} />
        </Pressable>
      </View>
      <View className="flex-1">
        <View
          importantForAccessibility="no-hide-descendants"
          className="mt-2 h-16 w-16 items-center justify-center rounded-full bg-surface"
        >
          <Feather name="map-pin" size={30} color={fg} />
        </View>
        <View className="mt-4 gap-2">
          <Text variant="label" muted>
            {t(`auth.setUp.locationOff.${cause}.overline`)}
          </Text>
          <Text variant="h1" accessibilityRole="header">
            {t(`auth.setUp.locationOff.${cause}.title`)}
          </Text>
          <Text muted>{t(`auth.setUp.locationOff.${cause}.body`)}</Text>
        </View>
        <Text variant="label" muted className="mb-2 mt-5">
          {t(ios ? 'auth.setUp.locationOff.howTo.ios' : 'auth.setUp.locationOff.howTo.android')}
        </Text>
        <View className="overflow-hidden rounded-sm border border-border" testID="location.steps">
          {steps.map((key, index) => (
            <View
              key={key}
              className={`min-h-12 flex-row items-center gap-3 px-4 py-2 ${
                index > 0 ? 'border-t border-border' : ''
              }`}
            >
              <View className="h-6 w-6 items-center justify-center rounded-full bg-fg">
                <Text variant="caption" className="font-display text-inverse-fg">
                  {index + 1}
                </Text>
              </View>
              <Text variant="body-sm" className="flex-1 font-title">
                {t(key)}
              </Text>
            </View>
          ))}
        </View>
        <Text variant="body-sm" muted className="mt-3">
          {t('auth.setUp.locationOff.rounded')}
        </Text>
      </View>
      <View className="gap-2">
        <Button
          label={t(ios ? 'auth.setUp.locationOff.openIos' : 'auth.setUp.locationOff.openAndroid')}
          onPress={() => void openSettings().catch(() => undefined)}
          testID="location.openSettings"
        />
        {city ? (
          <Button
            label={t(
              approximate
                ? 'auth.setUp.locationOff.keepApproximate'
                : 'auth.setUp.locationOff.useCity',
            )}
            variant="ghost"
            onPress={() =>
              cause === 'denied' && router.canGoBack() ? router.back() : router.push(city)
            }
            testID="location.useCity"
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
};
