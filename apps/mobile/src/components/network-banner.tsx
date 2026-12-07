import { Text, useScheme, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Platform, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { recheckConnection, useBannerStore } from '@/lib/reconnect';

const ICON_SIZE = 18;

/**
 * ES5: the banner across the top of the app while the phone is offline, and for a moment when
 * it is back. It is not shown on the entry route, where A0·E is the whole screen. Its words
 * come from the bundled catalogue, since it must render with no network.
 */
export const NetworkBanner = () => {
  const banner = useBannerStore((state) => state.banner);
  // The entry route (A0, A0·E) has no path segments.
  const segments: readonly string[] = useSegments();
  const onEntry = segments.length === 0;
  const insets = useSafeAreaInsets();
  const t = useTranslate();
  const tap = useHaptic('selection');
  const [trying, setTrying] = useState(false);
  const inverseFg = useThemeColor('inverse-fg');
  const success = useThemeColor('success');
  const scheme = useScheme();

  const offline = banner.status === 'offline';
  const message = offline
    ? t('offline.banner.offline')
    : banner.status === 'hidden'
      ? null
      : banner.sent === 0
        ? t('offline.banner.backOnline')
        : fillMessage(
            t(banner.sent === 1 ? 'offline.banner.sent.one' : 'offline.banner.sent.other'),
            {
              count: banner.sent,
            },
          );
  const shown = message !== null && !onEntry;

  // Android reads a live region by itself; iOS has none, so the change is announced there.
  useEffect(() => {
    if (shown && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(message);
  }, [shown, message]);

  if (!shown) return null;

  const retry = () => {
    if (trying) return;
    tap();
    setTrying(true);
    void recheckConnection()
      .catch(() => {})
      .finally(() => setTrying(false));
  };

  return (
    <View
      testID="offline"
      role="status"
      accessibilityLiveRegion="polite"
      // The banner's colour runs up behind the status bar.
      style={{ paddingTop: insets.top }}
      className={offline ? 'bg-inverse-bg' : 'bg-surface'}
    >
      {/* The offline banner is the inverse colour, so the clock and battery icons flip with it. */}
      {offline ? <StatusBar style={scheme === 'light' ? 'light' : 'dark'} /> : null}
      <View className="min-h-touch flex-row items-center gap-2 px-4 py-2">
        <Feather
          name={offline ? 'wifi-off' : 'check'}
          size={ICON_SIZE}
          color={offline ? inverseFg : success}
        />
        <Text
          variant="body-sm"
          className={`flex-1 font-title ${offline ? 'text-inverse-fg' : 'text-success'}`}
          testID={offline ? 'offline.message' : 'offline.backOnline'}
        >
          {message}
        </Text>
        {offline ? (
          <Pressable
            testID="offline.retry"
            accessibilityRole="button"
            accessibilityLabel={t(trying ? 'offline.banner.retrying' : 'offline.banner.retry')}
            accessibilityState={{ busy: trying }}
            // 30 px high by design; the touch area is 44.
            hitSlop={8}
            onPress={retry}
            className="h-[30px] items-center justify-center rounded-sm border border-inverse-fg px-3 active:opacity-80"
          >
            <Text variant="caption" className="font-display text-inverse-fg">
              {t(trying ? 'offline.banner.retrying' : 'offline.banner.retry')}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
};
