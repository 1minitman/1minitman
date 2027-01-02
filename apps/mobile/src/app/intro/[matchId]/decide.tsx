import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { useKeyedAction } from '@/lib/action-key';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY } from '@/lib/chats';
import { timeLeft } from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { introCalls, introMessages, untilIntroEnded, type IntroDecision } from '@/lib/intros';
import { MyIntroMessage, TheirIntroMessage } from '@/components/intro/intro-messages';
import { realtime } from '@/lib/realtime/realtime';
import { useIntroSession } from '@/lib/use-intro-session';
import { UpsellButton } from '@/components/upsell/upsell-button';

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
 * chooses, then "Both kept talking" (with a button to the chat, D9), or a
 * neutral "didn't click". A Black Badge member's Keep that needs `chat.full` (403 `entitlement`)
 * says the intro is saved and Premium continues it, with the refusal's upsell (P-1436). The outcome
 * is announced politely. Copy: GAP-MOD08-61.
 */
export default function DecideScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { matchId } = useLocalSearchParams<{ matchId: string }>();
  const { match, session, sessionId, needsTap } = useIntroSession(matchId);
  // Reached by a link before the intro was opened here (P-1045): D6, which waits for the tap.
  useEffect(() => {
    if (needsTap) router.replace(`/intro/${matchId}`);
  }, [needsTap, matchId, router]);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // P-1436: the Keep refused for `chat.full` names its upsell (D15 Premium).
  const [savedUpsell, setSavedUpsell] = useState<string | null>(null);
  const [notice, setNotice] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // P-1168: one key per decision, so a retry after a lost answer gets the first outcome back.
  const keyed = useKeyedAction();

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // The other member's choice arrives as `intro.decided`.
  useEffect(() => {
    if (!sessionId) return;
    return realtime().bus.on('intro.decided', (data) => {
      const event = data as {
        intro_session_id?: string;
        outcome?: Outcome;
        conversation_id?: string;
      } | null;
      if (event?.intro_session_id !== sessionId || !event.outcome) return;
      if (event.conversation_id) setConversationId(event.conversation_id);
      setOutcome(event.outcome);
    });
  }, [sessionId]);
  // Any outcome changes Chats: the fresh row loses the match, a kept chat gains a row.
  useEffect(() => {
    if (outcome === null || outcome === 'waiting') return;
    void queryClient.invalidateQueries({ queryKey: FRESH_MATCHES_KEY });
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
  }, [outcome, queryClient]);

  // Both kept talking opens the chat; otherwise (or without its id) the Chats tab.
  const toChats =
    conversationId !== null ? (
      <Button
        label={t('intro.toChat')}
        testID="decide.toChat"
        onPress={() => router.replace(`/chat/${conversationId}`)}
      />
    ) : (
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
        {shown === 'saved' ? <UpsellButton upsell={savedUpsell} testID="decide.upsell" /> : null}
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
              : errorText(t, toAppError(failure))}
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
  const { mine, theirs } = introMessages(data, match.data.other.user_id);
  const choose = async (decision: IntroDecision) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const result = await keyed(`decide:${data.id}:${decision}`, (key) =>
        // P-1232: D6 may open MF3 a moment before the server's clock ends the minute.
        untilIntroEnded(() => introCalls.decide(data.id, decision, key)),
      );
      setNotice(result.notice !== undefined);
      if (result.conversation_id) setConversationId(result.conversation_id);
      setOutcome(result.outcome);
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'entitlement') {
        setSavedUpsell(error.upsell);
        setOutcome('saved');
      } else setFailed(errorText(t, error));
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
      {/* P-1232: what was said, read from the session (D6 hands over at 0, and no socket event
          carries a message, GAP-MOD08-19, so the other's may not have shown there). */}
      <TheirIntroMessage message={theirs} name={name} prefix="decide" />
      {mine ? <MyIntroMessage message={mine} prefix="decide" /> : null}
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
