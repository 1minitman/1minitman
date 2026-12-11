import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Circle, Path, Polyline } from 'react-native-svg';
import { useTranslate } from '@/lib/i18n';

/**
 * R4 Password updated (MOD-03-MOB-07; board M-R4). The reset signed this phone in and ended every
 * other session; the API e-mails the confirmation. Continue opens L4, which greets the member and
 * then opens their first screen, as the board links.
 */
export default function ResetDone() {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const bg = useThemeColor('bg');
  const success = useThemeColor('success');
  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="resetDone">
      <View
        className="h-11 items-center justify-center"
        accessible
        accessibilityRole="image"
        accessibilityLabel={t('brand.name')}
      >
        <PairMark height={28} color={fg} />
      </View>
      <View className="flex-1 items-center justify-center gap-7">
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={t('auth.passwordUpdated.done')}
        >
          <Svg width={96} height={96} viewBox="0 0 96 96">
            <Circle cx={48} cy={48} r={46} fill={fg} />
            <Polyline
              points="30 49 42 61 66 36"
              fill="none"
              stroke={bg}
              strokeWidth={6}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
        </View>
        <View className="max-w-[330px] gap-2">
          <Text variant="h1" accessibilityRole="header" className="text-center">
            {t('auth.passwordUpdated.title')}
          </Text>
          <Text muted className="text-center">
            {t('auth.passwordUpdated.body')}
          </Text>
        </View>
        <View
          className="h-8 flex-row items-center gap-2 rounded border border-border px-3"
          testID="resetDone.confirmation"
        >
          <Svg
            width={16}
            height={16}
            viewBox="0 0 24 24"
            fill="none"
            stroke={success}
            strokeWidth={2.5}
          >
            <Path
              d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Polyline points="9 12 11 14 15 10" strokeLinecap="round" strokeLinejoin="round" />
          </Svg>
          <Text variant="body-sm" className="text-success">
            {t('auth.passwordUpdated.confirmation')}
          </Text>
        </View>
      </View>
      <Button
        label={t('auth.passwordUpdated.continue')}
        testID="resetDone.continue"
        onPress={() => router.replace('/signed-in')}
      />
    </SafeAreaView>
  );
}
