import { PairMark, useThemeColor } from '@1minitman/ui-native';
import { Pressable, View } from 'react-native';
import Svg, { Polyline } from 'react-native-svg';
import { useTranslate } from '@/lib/i18n';

export interface AuthHeaderProps {
  /** Null on screens with no way back (X1). */
  onBack: (() => void) | null;
}

/** The sign-in boards' header (L1 to L3, X1): back on the left, the pair mark in the middle. */
export const AuthHeader = ({ onBack }: AuthHeaderProps) => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  return (
    <View className="h-11 flex-row items-center justify-between">
      {onBack ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('auth.back')}
          testID="nav.back"
          onPress={onBack}
          className="-ml-2.5 h-11 w-11 items-center justify-center"
        >
          <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" stroke={fg} strokeWidth={2}>
            <Polyline points="15 18 9 12 15 6" strokeLinecap="round" strokeLinejoin="round" />
          </Svg>
        </Pressable>
      ) : (
        <View className="w-11" />
      )}
      <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
        <PairMark height={28} color={fg} />
      </View>
      <View className="w-11" />
    </View>
  );
};
