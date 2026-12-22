import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY } from '@/lib/chats';
import { timeLeft } from '@/lib/discovery';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { introCalls, type IntroDecision } from '@/lib/intros';
import { realtime } from '@/lib/realtime/realtime';
import { useIntroSession } from '@/lib/use-intro-session';

/** What MF3 shows once a choice is made: the API's answer or the `intro.decided` event's. */
type Outcome = 'waiting' | 'both_keep' | 'moved_on' | 'expired' | 'saved';

const OUTCOME_KEYS = {
  waiting: 'intro.decide.waiting',
  both_keep: 'intro.decide.bothKeep',
  moved_on: 'intro.decide.movedOn',
  expired: 'intro.decide.expired',
  saved: 'intro.decide.saved',
} as const satisfies Record<Outcome, string>;

/**
 * MF3 Keep talking or Move on (MOD-08-MOB-02, P-0812). Two real buttons and the time left to
 * choose (`decide_by`). The choice is blind and final (rule 5): "Waiting" until the other member
 * chooses, then "Both kept talking" (the chat opens, on Chats until D9 lands in P-0813), or a
 * neutral "didn't click". A Black Badge member's Keep that needs `chat.full` (403 `entitlement`)
 * says the intro is saved and Premium continues it; D15 is not built (GAP-MOD07-37). The outcome
 * is announced politely. Copy: GAP-MOD08-61.
 */
export default function DecideScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { matchId } = useLocalSearchParams<{ matchId: string }>();
  const { match, session, sessionId } = useIntroSession(matchId);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [notice, setNotice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // The other member's choice arrives as `intro.decided`.
  useEffect(() => {
    if (!sessionId) return;
    return realtime().bus.on('intro.decided', (data) => {
      const event = data as { intro_session_id?: string; outcome?: Outcome } | null;
      if (event?.intro_session_id === sessionId && event.outcome) setOutcome(event.outcome);
    });
  }, [sessionId]);
  // Any outcome changes Chats: the fresh row loses the match, a kept chat gains a row.
  useEffect(() => {
    if (outcome === null || outcome === 'waiting') return;
    void queryClient.invalidateQueries({ queryKey: FRESH_MATCHES_KEY });
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
  }, [outcome, queryClient]);

  const toChats = (
    <Button
      label={t('intro.toChats')}
      testID="decide.toChats"
      onPress={() => router.replace('/(tabs)/chats')}
    />
  );
  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.MF3">
      <ScrollView contentContainerClassName="items-center gap-5 px-6 py-8">
        <Text variant="h2" accessibilityRole="header">
          {t('intro.decide.title')}
        </Text>
        {body}
      </ScrollView>
    </SafeAreaView>
  );

  const name = match.data?.other.nickname ?? '';
  const sessionOutcome: Outcome | null =
    session.data?.status === 'expired'
      ? 'expired'
      : session.data?.outcome === 'both_keep' ||
          session.data?.outcome === 'moved_on' ||
          session.data?.outcome === 'expired'
        ? session.data.outcome
        : null;
  const shown = outcome ?? sessionOutcome;
  if (shown) {
    return frame(
      <>
        <Text
          className="text-center"
          accessibilityLiveRegion="polite"
          testID={`decide.outcome.${shown}`}
        >
          {fillMessage(t(OUTCOME_KEYS[shown]), { name })}
        </Text>
        {notice ? (
          <Text muted testID="decide.fairUse">
            {t('chat.fair_use')}
          </Text>
        ) : null}
        {shown === 'waiting' ? null : toChats}
      </>,
    );
  }

  const failure = match.error ?? session.error;
  if (failure) {
    const reason = toAppError(failure).reason;
    return frame(
      <>
        <ErrorText testID="decide.error">
          {reason === 'already_decided'
            ? t('intro.decided')
            : reason === 'entitlement'
              ? t('intro.badge')
              : messageOr(t, messageKeyFor(toAppError(failure)), 'error.internal')}
        </ErrorText>
        {toChats}
      </>,
    );
  }
  if (!match.data || !session.data) {
    return frame(
      <View testID="decide.loading">
        <Skeleton className="h-24 w-full rounded" />
      </View>,
    );
  }

  const data = session.data;
  const choose = async (decision: IntroDecision) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const result = await introCalls.decide(data.id, decision);
      setNotice(result.notice !== undefined);
      setOutcome(result.outcome);
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'entitlement') setOutcome('saved');
      else setFailed(messageOr(t, messageKeyFor(error), 'error.internal'));
    } finally {
      setBusy(false);
    }
  };

  return frame(
    <>
      <Text className="text-center" testID="decide.prompt">
        {fillMessage(t('intro.decide.prompt'), { name })}
      </Text>
      {data.decide_by ? (
        <Text muted testID="decide.left">
          {fillMessage(t('intro.decide.left'), timeLeft(data.decide_by, now))}
        </Text>
      ) : null}
      <View className="w-full gap-3">
        <Button
          label={t('intro.decide.keep')}
          testID="decide.keep"
          disabled={busy}
          onPress={() => void choose('keep')}
        />
        <Button
          label={t('intro.decide.moveOn')}
          variant="secondary"
          testID="decide.moveOn"
          disabled={busy}
          onPress={() => void choose('move_on')}
        />
      </View>
      {failed ? <ErrorText testID="decide.failed">{failed}</ErrorText> : null}
    </>,
  );
}
