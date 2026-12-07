import { size } from '@1minitman/tokens';
import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { Linking, Platform, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';

export interface OfflineProps {
  onRetry: () => void;
}

/**
 * Android can open its network settings directly. iOS only lets an app open its own page in
 * Settings, which is where mobile data for the app is switched; that is also the fallback.
 */
const openNetworkSettings = async (): Promise<void> => {
  try {
    if (Platform.OS === 'android')
      return await Linking.sendIntent('android.settings.WIRELESS_SETTINGS');
    await Linking.openSettings();
  } catch {
    await Linking.openSettings().catch(() => {});
  }
};

/**
 * A0·E Offline: shown instead of the splash when the phone has no connection. Its words come
 * from the bundled catalogue, because it must render with no network.
 */
export const Offline = ({ onRetry }: OfflineProps) => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  const tap = useHaptic('selection');

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="splash.offline">
      <View className="flex-1 items-center justify-center gap-6">
        <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
          <PairMark height={48} color={fg} />
        </View>
        <View className="h-16 w-16 items-center justify-center rounded-full border-[1.5px] border-border-strong">
          <Feather name="wifi-off" size={size.icon + 4} color={fg} />
        </View>
        <View className="max-w-[320px] gap-2">
          <Text variant="h2" accessibilityRole="header" className="text-center">
            {t('status.apiOffline')}
          </Text>
          <Text muted className="text-center">
            {t('app.offline.message')}
          </Text>
        </View>
      </View>
      <View className="gap-2">
        <Button
          label={t('common.retry')}
          testID="splash.offline.retry"
          onPress={() => {
            tap();
            onRetry();
          }}
        />
        <Button
          label={t('app.offline.openSettings')}
          variant="ghost"
          testID="splash.offline.settings"
          onPress={() => {
            tap();
            void openNetworkSettings();
          }}
        />
      </View>
    </SafeAreaView>
  );
};
