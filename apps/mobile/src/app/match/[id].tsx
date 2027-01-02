import {
  Button,
  PairMark,
  Skeleton,
  Text,
  useReduceMotion,
  useThemeColor,
} from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { View, AccessibilityInfo } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { useKeyedAction } from '@/lib/action-key';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY } from '@/lib/chats';
import { playChime } from '@/lib/chime';
import { discoveryCalls, timeLeft } from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { introCalls } from '@/lib/intros';
import { PUSH_ACCESS_KEY, pushAccess } from '@/lib/permissions/notifications';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { SETTINGS_KEY, settingsCalls } from '@/lib/settings';
import { armIntro } from '@/lib/use-intro-session';
import { RemoteImage } from '@/components/remote-image';
import { useLeaveIfBlocked } from '@/lib/use-leave-if-blocked';
import { avatarOf } from '@/lib/photo';
import { UpsellButton } from '@/components/upsell/upsell-button';

/**
 * D5 It's a match (MOD-07-MOB-07, P-0677), opened from D1 when a reaction completes a match.
 * The pair mark comes in (still, with reduced motion), a success haptic plays once, and the
 * other member's photo and name show with the time left for the intro (`intro_expires_at`),
 * updated each minute. It is plain text a screen reader reads on focus, not a live region, so
 * it is not announced every minute. "Keep browsing" goes back to the deck.
 * The match chime plays once with it when the member has sounds on (`sounds_enabled`, off by
 * default; plan §3.3 and §7 D5), and the silent switch silences it (P-0668, GAP-MOD07-38).
 * "Start your intro" opens D6, and "Skip intro, open chat" (P-0812) shows with `chat.skip_intro`
 * (Premium and Gold): it opens the chat (D9) or says why not
 * (`conversation_limit`, with the refusal's upsell to D15, P-1436). A maybe match is MF1's two-sided view
 * (MOD-07-MOB-08, P-0884): "You're both a little curious", the intro and "Later", which says how
 * long it waits (the same `intro_expires_at`); the one-sided view is `app/maybe.tsx`.
 * P-1192 (TRX-966, store S12): "Get notified when {name} replies" (the MOD-07 plan's D5 row, its
 * own wording) opens C7, the push primer, while the system has never asked about push; once asked,
 * allowed or not, it is gone.
 */
/** C7, the push primer (MOD-03-MOB-05); its Back and Not now come back here. */
const NOTIFICATIONS_ROUTE = '/notifications';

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
  useLeaveIfBlocked(match.data?.other.user_id);
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  // C7 marks this stale once the system has answered, so back on D5 (still mounted) the link goes.
  const push = useQuery({ queryKey: PUSH_ACCESS_KEY, queryFn: pushAccess, staleTime: 0 });
  const queryClient = useQueryClient();
  const [skipping, setSkipping] = useState(false);
  const [skipFailed, setSkipFailed] = useState<string | null>(null);
  // P-1436: a skip refused at the conversation limit names its upsell.
  const [skipUpsell, setSkipUpsell] = useState<string | null>(null);
  // P-1168: one key per skip, so a retry after a lost answer opens the chat, not `already_decided`.
  const keyed = useKeyedAction();
  const [fairUse, setFairUse] = useState<string | null>(null);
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
  // P-1076 (1MM-STD-03 section 7.4 rule 5): the match is announced once, on both platforms.
  const announced = useRef(false);
  const maybeKind = match.data?.kind === 'maybe';
  const matched = match.data?.other;
  useEffect(() => {
    if (!matched || announced.current) return;
    announced.current = true;
    AccessibilityInfo.announceForAccessibility(
      `${t(maybeKind ? 'maybe.title' : 'match.title')} ${matched.nickname}, ${matched.age}`,
    );
  }, [matched, maybeKind, t]);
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
                : errorText(t, toAppError(match.error))}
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

  const { other, kind, intro_expires_at, intro_status } = match.data;
  // P-1028 (TRX-804) M16: an intro already decided (or expired) has nothing to start or skip.
  const sessionId =
    intro_status === 'decided' || intro_status === 'expired' ? null : match.data.intro_session_id;
  const left = timeLeft(intro_expires_at, now);
  const maybe = kind === 'maybe';
  const canSkip = sessionId !== null && entitlements.data?.entitlements['chat.skip_intro'] === true;

  const skip = async () => {
    if (!sessionId || skipping) return;
    setSkipping(true);
    setSkipFailed(null);
    setSkipUpsell(null);
    try {
      const result = await keyed(`skip:${sessionId}`, (key) => introCalls.skip(sessionId, key));
      void queryClient.invalidateQueries({ queryKey: FRESH_MATCHES_KEY });
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      // The Gold fair-use notice is shown before leaving; otherwise straight to the chat.
      if (result.notice) setFairUse(result.conversation_id);
      else router.replace(`/chat/${result.conversation_id}`);
    } catch (thrown) {
      const error = toAppError(thrown);
      setSkipFailed(errorText(t, error));
      setSkipUpsell(error.upsell);
      // 409 `already_decided` (P-1028 (TRX-804) M16): the match is read again, so Skip and Start go.
      if (error.reason === 'already_decided') void match.refetch();
    } finally {
      setSkipping(false);
    }
  };
  return (
    <SafeAreaView
      className="flex-1 items-center justify-center gap-5 bg-bg px-6"
      testID={maybe ? 'screen.MF1' : 'screen.D5'}
    >
      <Animated.View style={markStyle} testID="match.mark">
        <PairMark height={96} color={ink} />
      </Animated.View>
      <Text variant="h2" accessibilityRole="header" testID="match.title">
        {t(maybe ? 'maybe.title' : 'match.title')}
      </Text>
      <View className="items-center gap-2">
        {avatarOf(other) ? (
          <RemoteImage
            {...avatarOf(other)!}
            className="h-28 w-28 rounded-full"
            testID="match.photo"
            // Decorative: the name is the next line (1MM-STD-03 section 7.4 rule 3).
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          />
        ) : null}
        <Text variant="h3">{`${other.nickname}, ${other.age}`}</Text>
      </View>
      <Text muted testID="match.countdown">
        {fillMessage(t('match.countdown'), left)}
      </Text>
      {fairUse !== null ? (
        <>
          <Text muted testID="match.fairUse">
            {t('chat.fair_use')}
          </Text>
          <Button
            label={t('intro.toChat')}
            testID="match.toChat"
            onPress={() => router.replace(`/chat/${fairUse}`)}
          />
        </>
      ) : (
        <View className="w-full gap-3">
          {sessionId ? (
            <Button
              label={t('match.startIntro')}
              testID="match.startIntro"
              onPress={() => {
                // The member's tap opens the intro (P-1045): D6 reads it without asking again.
                armIntro(match.data.id);
                router.push(`/intro/${match.data.id}`);
              }}
            />
          ) : null}
          {canSkip ? (
            <Button
              label={t('match.skipIntro')}
              variant="secondary"
              testID="match.skipIntro"
              disabled={skipping}
              onPress={() => void skip()}
            />
          ) : null}
          {skipFailed ? <ErrorText testID="match.skipFailed">{skipFailed}</ErrorText> : null}
          {skipFailed ? <UpsellButton upsell={skipUpsell} testID="match.skipUpsell" /> : null}
          {maybe && sessionId ? (
            <Button
              label={fillMessage(t('maybe.later'), left)}
              variant="secondary"
              testID="maybe.later"
              onPress={() => router.back()}
            />
          ) : null}
          <Button
            label={t('match.keepBrowsing')}
            variant={sessionId ? 'secondary' : 'primary'}
            testID="match.keepBrowsing"
            onPress={() => router.back()}
          />
          {push.isSuccess && push.data === null ? (
            <Button
              label={fillMessage(t('match.getNotified'), { name: other.nickname })}
              variant="ghost"
              testID="match.getNotified"
              onPress={() => router.push(NOTIFICATIONS_ROUTE)}
            />
          ) : null}
        </View>
      )}
    </SafeAreaView>
  );
}
