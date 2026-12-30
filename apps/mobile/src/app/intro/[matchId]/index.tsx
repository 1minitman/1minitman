import { Button, Skeleton, Text, TextField, useReduceMotion } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ScrollView,
  View,
  AccessibilityInfo,
  Keyboard,
  type ScrollViewInstance,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { useKeyedAction } from '@/lib/action-key';
import { CountdownRing } from '@/components/intro/countdown-ring';
import { useConfig } from '@/lib/config';
import { toAppError, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, fieldErrorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import {
  INTRO_TEXT_MAX_DEFAULT,
  INTRO_VOICE_MAX_DEFAULT,
  IntroVoiceMaxSchema,
  RING_WARN_S,
  clock,
  introCalls,
  introKey,
  introMessages,
  ringShare,
  secondsLeft,
  serverNow,
  type IntroSession,
} from '@/lib/intros';
import { useIntroSession } from '@/lib/use-intro-session';
import { VoiceRecorder } from '@/components/chat/voice-note';
import { MyIntroMessage, TheirIntroMessage } from '@/components/intro/intro-messages';
import { MEDIA_WAITS_MS, mayBeProcessing } from '@/lib/thread';
import { z } from 'zod';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { useLeaveIfBlocked } from '@/lib/use-leave-if-blocked';

const TextMaxSchema = z.number().int().min(1).max(1000);
const length = (text: string) => Array.from(text.trim()).length;

/**
 * D6 1-Minute Intro, text only (MOD-08-MOB-02, P-0812; MF2's voice note is P-0817). Opening the
 * screen opens the intro; the minute starts once both members are here (rule 2). Live: the ring
 * empties over `duration_s` (10 s steps with reduced motion, a `double-soft` haptic at 10 s
 * left, the time remaining as text), and each member sends one message of at most
 * `intro.text_max_chars` (rule 3). Untimed intros have no ring. When it ends MF3 takes over.
 * "Not this time" only leaves: the intro waits until it expires (plan Q1). Without the Black
 * Badge (403 `entitlement`) it says so; B0 is not built (GAP-MOD07-37). Copy: GAP-MOD08-61.
 */
/**
 * The number under the ring: every second, or with reduced motion in 10 s steps, rounded up so it
 * never says less time than is left (1MM-STD-03 section 7.3; P-1077).
 */
export const shownLeft = (left: number, still: boolean) =>
  still ? Math.ceil(left / 10) * 10 : left;

export default function IntroScreen() {
  const t = useTranslate();
  const router = useRouter();
  const { matchId } = useLocalSearchParams<{ matchId: string }>();
  const { match, session, sessionId, needsTap, start } = useIntroSession(matchId);
  useLeaveIfBlocked(match.data?.other.user_id);
  const textMax = useConfig('intro.text_max_chars', TextMaxSchema, INTRO_TEXT_MAX_DEFAULT);
  const still = useReduceMotion();
  const warn = useHaptic('double-soft');
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  // P-1012 (X1): a 429 holds Send until its wait is over.
  const wait = useRetryWait();
  const [voiceMode, setVoiceMode] = useState(false);
  const mounted = useRef(true);
  // P-1312 (TRX-1086): once the keyboard is up, the message field and Send are scrolled into view.
  // iOS does not scroll a focused field above the keyboard by itself, so with the offline banner
  // up the field and Send stayed under it (the frame now ends at the keyboard, the content not).
  // On Android the frame shrinks after the keyboard's event, so the scroll also follows the frame.
  const scroller = useRef<ScrollViewInstance>(null);
  const typing = useRef(false);
  const keyboardUp = useRef(false);
  const toEnd = useCallback(() => {
    if (typing.current && keyboardUp.current) scroller.current?.scrollToEnd({ animated: !still });
  }, [still]);
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => {
      keyboardUp.current = true;
      toEnd();
    });
    const hidden = Keyboard.addListener('keyboardDidHide', () => {
      keyboardUp.current = false;
    });
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, [toEnd]);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const [voiceLine, setVoiceLine] = useState<string | null>(null);
  const voiceMaxS = useConfig(
    'intro.voice_max_seconds',
    IntroVoiceMaxSchema,
    INTRO_VOICE_MAX_DEFAULT,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  // P-1168: one key per message (its text or its voice note), kept when the member tries again, so
  // a message that landed while its answer was lost comes back as sent, not as `already_sent`.
  const keyed = useKeyedAction();
  const [now, setNow] = useState(() => Date.now());
  const warned = useRef(false);

  const data = session.data;
  const live = data?.status === 'live';
  const endsAt = live ? data.ends_at : null;
  // P-1232: the countdown runs on the server's clock (the session's `Date` offset), so 0 here is
  // `ends_at` passed there, when the API already takes the decision.
  const left = secondsLeft(endsAt, serverNow(sessionId, now));
  const { refetch } = session;
  const handedOver = useRef(false);
  const toDecide = useCallback(() => {
    if (handedOver.current) return;
    handedOver.current = true;
    router.replace(`/intro/${matchId}/decide`);
  }, [matchId, router]);

  // The clock ticks each second while the minute runs.
  useEffect(() => {
    if (!endsAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [endsAt]);
  // 10 s left: the haptic, once. At 0 MF3 takes over at once (P-1232: the worker's intro.expire
  // ends the session up to 5 minutes later), and the session is read again.
  useEffect(() => {
    if (left === null) return;
    if (left <= RING_WARN_S && left > 0 && !warned.current) {
      warned.current = true;
      warn();
      // P-1076 (1MM-STD-03 section 7.4 rule 5): the timer's turning points are said, politely.
      AccessibilityInfo.announceForAccessibility(
        fillMessage(t('intro.timeLeft'), { time: clock(left) }),
      );
    }
    if (left === 0) {
      AccessibilityInfo.announceForAccessibility(t('intro.timeUp'));
      void refetch();
      toDecide();
    }
  }, [left, warn, refetch, t, toDecide]);
  // Ended (the worker's intro.ended, or a read after it): MF3 takes over.
  useEffect(() => {
    if (data?.status === 'ended') toDecide();
  }, [data?.status, toDecide]);

  const leave = (
    <Button
      label={t('intro.notThisTime')}
      variant="secondary"
      testID="intro.notThisTime"
      onPress={() => router.back()}
    />
  );
  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D6">
      <KeyboardSafe>
        <ScrollView
          ref={scroller}
          onLayout={toEnd}
          testID="intro.scroll"
          contentContainerClassName="items-center gap-5 px-6 py-8"
        >
          <Text variant="h2" accessibilityRole="header">
            {t('intro.title')}
          </Text>
          {body}
        </ScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );

  const failure = match.error ?? session.error;
  if (failure) {
    const reason = toAppError(failure).reason;
    const message =
      reason === 'entitlement'
        ? t('intro.badge')
        : reason === 'not_found'
          ? t('intro.unavailable')
          : errorText(t, toAppError(failure));
    return frame(
      <>
        <ErrorText testID="intro.error">{message}</ErrorText>
        {reason === 'expired' || reason === 'already_decided' || reason === 'entitlement' ? (
          <Button
            label={t('intro.toChats')}
            testID="intro.toChats"
            onPress={() => router.replace('/(tabs)/chats')}
          />
        ) : (
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="intro.retry"
            onPress={() => void (match.error ? match.refetch() : session.refetch())}
          />
        )}
        {leave}
      </>,
    );
  }
  if (match.data && sessionId === null) {
    return frame(
      <>
        <Text muted testID="intro.unavailable">
          {t('intro.unavailable')}
        </Text>
        {leave}
      </>,
    );
  }
  // Reached by a link (P-1045): nothing opens the intro until the member taps Start.
  if (match.data && needsTap) {
    return frame(
      <>
        <Text className="text-center" testID="intro.start.body">
          {fillMessage(t('intro.start.body'), { name: match.data.other.nickname })}
        </Text>
        <Button label={t('intro.start.button')} testID="intro.start" onPress={start} />
        {leave}
      </>,
    );
  }
  if (!match.data || !data) {
    return frame(
      <View testID="intro.loading">
        <Skeleton className="h-40 w-40 rounded-full" />
      </View>,
    );
  }

  const name = match.data.other.nickname;
  const { mine, theirs } = introMessages(data, match.data.other.user_id);

  // A refused send that says the session moved on is read again: `already_sent`, and 409
  // `conversation_not_live` (P-1028 (TRX-804) M16), whose new state takes the composer away (the
  // match too, as a block or an ended match also answers it).
  const reread = (error: AppError) => {
    if (error.reason === 'already_sent') void refetch();
    if (error.reason === 'conversation_not_live') {
      void refetch();
      void match.refetch();
    }
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sending || wait.waiting || length(body) > textMax) return;
    setSending(true);
    setSendError(null);
    try {
      const sent = await keyed(`text:${data.id}:${body}`, (key) =>
        introCalls.sendText(data.id, body, key),
      );
      queryClient.setQueryData<IntroSession>(introKey(data.id), (old) =>
        old ? { ...old, messages: [...old.messages, sent] } : old,
      );
      setText('');
    } catch (thrown) {
      // A 422 on the message says what is wrong with it (P-1012, X2).
      const error = toAppError(thrown);
      wait.holdFor(error);
      setSendError(fieldErrorText(t, error, 'body', t('intro.message')) ?? errorText(t, error));
      reread(error);
    } finally {
      setSending(false);
    }
  };

  // MF2: a voice note instead of text. While it is still being processed (409 `media_not_ready`), the
  // same note is sent again after a wait, a few times, then it is the member's to try again.
  const sendVoice = async (mediaId: string) => {
    setSending(true);
    setSendError(null);
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const sent = await keyed(`voice:${data.id}:${mediaId}`, (key) =>
            introCalls.sendVoice(data.id, mediaId, key),
          );
          queryClient.setQueryData<IntroSession>(introKey(data.id), (old) =>
            old ? { ...old, messages: [...old.messages, sent] } : old,
          );
          setVoiceMode(false);
          setVoiceLine(null);
          return;
        } catch (thrown) {
          const error = toAppError(thrown);
          const wait = MEDIA_WAITS_MS[attempt];
          if (!mayBeProcessing(error)) {
            setVoiceLine(null);
            setSendError(errorText(t, error));
            reread(error);
            return;
          }
          if (wait === undefined) {
            setVoiceLine(t('intro.voice.stillProcessing'));
            return;
          }
          setVoiceLine(t('intro.voice.processing'));
          await new Promise((resolve) => setTimeout(resolve, wait));
          // Left the screen while waiting: the note is not sent again.
          if (!mounted.current) return;
        }
      }
    } finally {
      setSending(false);
    }
  };

  if (data.status === 'expired' || data.status === 'decided' || data.status === 'ended') {
    return frame(
      <>
        <Text muted testID={`intro.state.${data.status}`}>
          {t(data.status === 'ended' ? 'intro.timeUp' : `intro.${data.status}`)}
        </Text>
        <Button
          label={t('intro.toChats')}
          testID="intro.toChats"
          onPress={() => router.replace('/(tabs)/chats')}
        />
      </>,
    );
  }

  if (data.status === 'waiting') {
    return frame(
      <>
        <Text testID="intro.waiting" className="text-center">
          {fillMessage(t('intro.waiting'), { name })}
        </Text>
        {leave}
      </>,
    );
  }

  const tooLong = length(text) > textMax;
  return frame(
    <>
      {data.untimed || left === null ? (
        <Text muted testID="intro.untimed">
          {t('intro.untimed')}
        </Text>
      ) : (
        <View className="items-center gap-2">
          <CountdownRing share={ringShare(left, data.duration_s, still)} />
          <Text variant="h3" testID="intro.clock">
            {left === 0
              ? t('intro.timeUp')
              : fillMessage(t('intro.timeLeft'), { time: clock(shownLeft(left, still)) })}
          </Text>
        </View>
      )}
      <TheirIntroMessage message={theirs} name={name} prefix="intro" />
      {mine ? (
        <MyIntroMessage message={mine} prefix="intro" />
      ) : voiceMode ? (
        <View className="w-full gap-3">
          <VoiceRecorder
            kind="voice_intro"
            capMs={voiceMaxS * 1000}
            online={!sending}
            testID="intro.voice"
            onCancel={() => setVoiceMode(false)}
            onUploaded={(mediaId) => void sendVoice(mediaId)}
          />
          {voiceLine ? (
            <Text accessibilityLiveRegion="polite" testID="intro.voice.status">
              {voiceLine}
            </Text>
          ) : null}
          {sendError ? <ErrorText testID="intro.voice.error">{sendError}</ErrorText> : null}
        </View>
      ) : (
        <View className="w-full gap-3">
          <TextField
            label={t('intro.message')}
            value={text}
            onChangeText={setText}
            onFocus={() => {
              typing.current = true;
            }}
            onBlur={() => {
              typing.current = false;
            }}
            multiline
            testID="d6-msg"
            hint={fillMessage(t('intro.count'), { count: length(text), max: textMax })}
            error={
              tooLong
                ? fillMessage(t('error.field.too_long'), {
                    label: t('intro.message'),
                    max: textMax,
                  })
                : sendError
            }
          />
          <Button
            label={t('intro.send')}
            testID="intro.send"
            disabled={sending || wait.waiting || tooLong || length(text) === 0}
            onPress={() => void send()}
          />
          <Button
            label={t('voice.record')}
            variant="ghost"
            testID="intro.voice.open"
            onPress={() => setVoiceMode(true)}
          />
        </View>
      )}
      {leave}
    </>,
  );
}
