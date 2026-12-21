import {
  Button,
  PairMark,
  Skeleton,
  Text,
  useReduceMotion,
  useThemeColor,
} from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Image, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { playChime } from '@/lib/chime';
import { discoveryCalls, timeLeft } from '@/lib/discovery';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { messageOr, useTranslate } from '@/lib/i18n';
import { SETTINGS_KEY, settingsCalls } from '@/lib/settings';

/**
 * D5 It's a match (MOD-07-MOB-07, P-0677), opened from D1 when a reaction completes a match.
 * The pair mark comes in (still, with reduced motion), a success haptic plays once, and the
 * other member's photo and name show with the time left for the intro (`intro_expires_at`),
 * updated each minute. It is plain text a screen reader reads on focus, not a live region, so
 * it is not announced every minute. "Keep browsing" goes back to the deck.
 * The match chime plays once with it when the member has sounds on (`sounds_enabled`, off by
 * default; plan §3.3 and §7 D5), and the silent switch silences it (P-0668, GAP-MOD07-38).
 * Not here yet: "Skip intro, open chat" (MOD-08's chat) and the maybe match's two sides (MF1,
 * MOD-07-MOB-08); a maybe reads as one here.
 */
export default function MatchScreen() {
  const t = useTranslate();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const still = useReduceMotion();
  const success = useHaptic('success');
  const ink = useThemeColor('fg');
  const match = useQuery({
    queryKey: ['discovery', 'match', id],
    queryFn: () => discoveryCalls.match(id),
  });
  const [now, setNow] = useState(() => Date.now());
  const enter = useSharedValue(still ? 1 : 0);

  const ready = match.data !== undefined;
  // Sounds are off unless the member turned them on; no answer means no sound.
  const settings = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: settingsCalls.settings,
    staleTime: 60_000,
  });
  const soundsOn = settings.data?.sounds_enabled === true;
  // The chime plays once per screen, not again when the settings or reduce motion change.
  const chimed = useRef(false);
  useEffect(() => {
    if (!ready || !soundsOn || chimed.current) return;
    chimed.current = true;
    playChime();
  }, [ready, soundsOn]);
  // Once the match is there: the mark comes in and the haptic plays, once.
  useEffect(() => {
    if (!ready) return;
    success();
    if (!still) enter.value = withTiming(1, { duration: 400 });
  }, [ready, still, success, enter]);

  const markStyle = useAnimatedStyle(() => ({
    opacity: enter.value,
    transform: [{ scale: 0.8 + enter.value * 0.2 }],
  }));

  // The countdown moves on each minute.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  if (!match.data) {
    return (
      <SafeAreaView
        className="flex-1 items-center justify-center gap-4 bg-bg px-6"
        testID="screen.D5"
      >
        {match.error ? (
          <>
            <ErrorText testID="match.error">
              {toAppError(match.error).reason === 'not_found'
                ? t('match.notFound')
                : messageOr(t, messageKeyFor(toAppError(match.error)), 'error.internal')}
            </ErrorText>
            <Button
              label={t('match.keepBrowsing')}
              variant="secondary"
              testID="match.back"
              onPress={() => router.back()}
            />
          </>
        ) : (
          <View testID="match.loading">
            <Skeleton className="h-40 w-40 rounded-full" />
          </View>
        )}
      </SafeAreaView>
    );
  }

  const { other, kind, intro_expires_at } = match.data;
  const left = timeLeft(intro_expires_at, now);
  return (
    <SafeAreaView
      className="flex-1 items-center justify-center gap-5 bg-bg px-6"
      testID="screen.D5"
    >
      <Animated.View style={markStyle} testID="match.mark">
        <PairMark height={96} color={ink} />
      </Animated.View>
      <Text variant="h2" accessibilityRole="header" testID="match.title">
        {t(kind === 'maybe' ? 'match.titleMaybe' : 'match.title')}
      </Text>
      <View className="items-center gap-2">
        {other.photo_url ? (
          <Image
            source={{ uri: other.photo_url }}
            className="h-28 w-28 rounded-full"
            testID="match.photo"
          />
        ) : null}
        <Text variant="h3">{`${other.nickname}, ${other.age}`}</Text>
      </View>
      <Text muted testID="match.countdown">
        {fillMessage(t('match.countdown'), left)}
      </Text>
      <Button
        label={t('match.keepBrowsing')}
        testID="match.keepBrowsing"
        onPress={() => router.back()}
      />
    </SafeAreaView>
  );
}
