import { PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import type { ComponentRef } from 'react';
import { Pressable, View, type Text as NativeText } from 'react-native';
import Svg, { Line, Polyline } from 'react-native-svg';
import { useTranslate } from '@/lib/i18n';
import { useFocusOnMount } from '@/lib/a11y-focus';

export interface AuthHeaderProps {
  /** Null on screens with no way back (X1). */
  onBack: (() => void) | null;
  /** A screen title in place of the pair mark (PM5, PM7). */
  title?: string;
  /** A close cross in place of the back arrow (PM6, opened from an alert). */
  close?: boolean;
}

/**
 * The sign-in boards' header (L1 to L3, X1): back on the left, the pair mark in the middle; on
 * the security boards a title in the middle (PM5, PM7) or a close cross (PM6). An empty title
 * (D4, the profile) leaves the middle blank: neither the pair mark nor an empty heading.
 */
export const AuthHeader = ({ onBack, title, close = false }: AuthHeaderProps) => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  // P-1076: a new screen's title takes the screen reader's focus.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>(Boolean(title));
  return (
    <View className="h-11 flex-row items-center justify-between">
      {onBack ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={close ? t('security.close') : t('auth.back')}
          testID="nav.back"
          onPress={onBack}
          className="-ml-2.5 h-11 w-11 items-center justify-center"
        >
          <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" stroke={fg} strokeWidth={2}>
            {close ? (
              <>
                <Line x1={18} y1={6} x2={6} y2={18} strokeLinecap="round" />
                <Line x1={6} y1={6} x2={18} y2={18} strokeLinecap="round" />
              </>
            ) : (
              <Polyline points="15 18 9 12 15 6" strokeLinecap="round" strokeLinejoin="round" />
            )}
          </Svg>
        </Pressable>
      ) : (
        <View className="w-11" />
      )}
      {title === '' ? (
        // P-1274 (survey P-1264 G3): no title, no heading; the space stays so the row keeps its shape.
        <View className="flex-1" />
      ) : title !== undefined ? (
        <Text
          ref={titleRef}
          variant="title"
          accessibilityRole="header"
          className="flex-1 text-center"
        >
          {title}
        </Text>
      ) : (
        <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
          <PairMark height={28} color={fg} />
        </View>
      )}
      <View className="w-11" />
    </View>
  );
};
