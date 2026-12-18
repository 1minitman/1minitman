import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { TextLink } from '@/components/sign-up/parts';
import { useTranslate } from '@/lib/i18n';
import { ENTRY_ROUTE, setUpLinkFor } from '@/lib/sign-up/setup-links';

/**
 * C1·X · Under 18 (M-C1X board, MOD-03-MOB-05). The API has deleted the account and paused
 * sign-up on this device for 30 days; the session is already cleared. "Contact support" is a
 * link once H1 exists (link map); Close goes to the entry route, which opens the welcome flow.
 */
export const AgeBlockedScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const help = setUpLinkFor('help');
  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="ageBlocked">
      <View className="h-touch items-center justify-center">
        <PairMark height={28} color={fg} cut="small" />
      </View>
      <View className="flex-1 items-center justify-center gap-6">
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          className="h-20 w-20 items-center justify-center rounded-full border-2 border-fg"
        >
          <Text variant="h1">{t('auth.setUp.underAge.mark')}</Text>
        </View>
        <View className="items-center gap-2">
          <Text variant="h1" accessibilityRole="header" className="text-center">
            {t('auth.setUp.underAge.title')}
          </Text>
          <Text muted className="text-center">
            {t('auth.setUp.underAge.body')}
          </Text>
        </View>
        <View className="gap-1 self-stretch rounded-sm bg-surface p-3">
          <Text variant="body-sm" className="font-title">
            {t('auth.setUp.underAge.wrongTitle')}
          </Text>
          <Text variant="body-sm" muted>
            {t('auth.setUp.underAge.wrongBody')}
          </Text>
          {help ? (
            <TextLink
              label={t('auth.setUp.underAge.support')}
              onPress={() => router.push(help)}
              testID="ageBlocked.support"
            />
          ) : null}
        </View>
      </View>
      <Button
        label={t('auth.setUp.underAge.close')}
        onPress={() => router.replace(ENTRY_ROUTE)}
        testID="ageBlocked.close"
      />
    </SafeAreaView>
  );
};
