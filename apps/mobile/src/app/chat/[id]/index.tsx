import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, FlatList, Pressable, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ImageAttach } from '@/components/chat/chat-images';
import { EffectPlayer, EffectTray, effectName } from '@/components/chat/effects';
import { VoiceRecorder } from '@/components/chat/voice-note';
import {
  MessageRow,
  PendingRow,
  messageText,
  type PendingMessage,
} from '@/components/chat/message-row';
import { ErrorText } from '@/components/feedback';
import {
  forgetDropped,
  queueChatMessage,
  queuedChatMessages,
  queuedText,
  sendFailureOf,
  useChatOutboxStore,
} from '@/lib/chat-outbox';
import { CONVERSATIONS_KEY, chatsCalls, rowTime } from '@/lib/chats';
import { useConfig } from '@/lib/config';
import { EFFECTS_ENTITLEMENT, EFFECTS_KEY, effectsCalls, sendableEffects } from '@/lib/effects';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { uuidv7 } from '@/lib/id';
import { useIsOnline } from '@/lib/network';
import { outbox, useOutboxStore } from '@/lib/outbox';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { realtime } from '@/lib/realtime/realtime';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import { useDataSaver } from '@/lib/data-saver';
import {
  CHAT_VOICE_MAX_DEFAULT,
  ChatVoiceMaxSchema,
  IMAGES_MAX_DEFAULT,
  ImagesMaxSchema,
  MEDIA_WAITS_MS,
  MESSAGE_MAX_DEFAULT,
  MessageMaxSchema,
  REACTIONS_DEFAULT,
  ReactionSetSchema,
  TYPING_IDLE_MS,
  TYPING_RESEND_MS,
  mayBeProcessing,
  newestFromOthers,
  seenMessageId,
  threadCalls,
  threadKey,
  withDeleted,
  withMessage,
  withReaction,
  type Message,
  type ThreadData,
} from '@/lib/thread';
import { useThread } from '@/lib/use-thread';
import { useFlag } from '@/stores/flags';
import { usePreferencesStore } from '@/stores/preferences';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { ComposerTool } from '@/components/chat/composer-tool';
import { LARGE_TEXT_SCALE } from '@/lib/text-scale';
import { useKeyboardShown } from '@/lib/use-keyboard-shown';
import { handOffSheet } from '@/lib/safety';
import { useLeaveIfBlocked } from '@/lib/use-leave-if-blocked';
import { useLoadState } from '@/lib/load-state';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { planUpsell } from '@/lib/upsell';

const length = (text: string) => Array.from(text.trim()).length;

type Row = { pending: PendingMessage } | { message: Message };

/**
 * D9 Chat thread (MOD-08-MOB-03, P-0813). The messages, newest at the bottom, with earlier ones on
 * request; each reads as one item with sender and time. The composer `d9-msg` (at most
 * `chat.message_max_chars`) sends with a client id, so Retry replays safely; a `safety_filter`
 * refusal keeps the text and is never sent again by itself. ES6 (P-0883): a text written offline,
 * or whose send lost the connection, waits in the outbox and goes once (photos and voice need the
 * network); a message not sent says why (`send_failure_t`) with Try again (not when blocked or
 * restricted; after the wait when rate limited), See why (restricted) and Delete, always. Long press: Reply, Copy (written to the clipboard, never read from it), Delete
 * (own messages) and one reaction from `chat.reaction_set` (six by default, GAP-MOD08-09). Opening
 * reads the conversation up to its newest message; Gold sees "Seen" (rule 12). The other member's
 * typing shows as a line. Read-only shows the reason and closed says so (never why, rule 9) in place
 * of the composer; without `chat.full` the Black Badge line does, with "Get Premium" for a verified
 * member (P-1436).
 * The header names the other member from the thread (`other`, P-0837) with the verified mark, and
 * Report and Block act on them; the Chats list's row is only a fallback while the thread loads.
 * "Details" opens D10 (P-0814). The call button shows only while `calls.enabled` is on and opens
 * MF4 (P-0816). Not here: effects (P-0836), calls themselves (after launch), presence, the
 * safe-date bar, attachments (P-0817).
 */
export default function ChatScreen() {
  // P-1249: the composer folds its tools into one row while the keyboard is up.
  const keyboardShown = useKeyboardShown();
  const { fontScale } = useWindowDimensions();
  const twoRowHeader = fontScale >= LARGE_TEXT_SCALE;
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline();
  const { id } = useLocalSearchParams<{ id: string }>();
  const me =
    useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS }).data?.id ??
    null;
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const list = useQuery({ queryKey: CONVERSATIONS_KEY, queryFn: () => chatsCalls.conversations() });
  const row = list.data?.items.find((item) => item.conversation_id === id) ?? null;
  const { thread, messages, participant, watermark, closed, typing, other } = useThread(id, me);
  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const threadLoad = useLoadState(thread);
  const otherId = other?.user_id ?? row?.other_user_id ?? null;
  useLeaveIfBlocked(otherId);
  const textMax = useConfig('chat.message_max_chars', MessageMaxSchema, MESSAGE_MAX_DEFAULT);
  const reactionSet = useConfig('chat.reaction_set', ReactionSetSchema, [...REACTIONS_DEFAULT]);

  const [text, setText] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [voiceOpen, setVoiceOpen] = useState(false);
  // Message effects (P-0836): the catalogue, the one picked for the next message, and the one playing.
  const effectsOn = entitlements.data?.entitlements[EFFECTS_ENTITLEMENT] === true;
  const catalogue = useQuery({
    queryKey: EFFECTS_KEY,
    queryFn: effectsCalls.list,
    staleTime: Infinity,
  });
  const effects = sendableEffects(catalogue.data ?? [], entitlements.data?.role ?? null, effectsOn);
  const [trayOpen, setTrayOpen] = useState(false);
  const [effectKey, setEffectKey] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ id: string; ref: string } | null>(null);
  const played = useRef(new Set<string>());
  const refOf = useCallback(
    (key: string) =>
      catalogue.data?.find((effect) => effect.key === key)?.animation_ref ?? `lottie/${key}`,
    [catalogue.data],
  );
  // Plays once per message, only as it arrives or is sent here: never from history (coordinator).
  const play = useCallback(
    (messageId: string, key: string | null) => {
      if (!key || played.current.has(messageId)) return;
      played.current.add(messageId);
      setPlaying({ id: messageId, ref: refOf(key) });
    },
    [refOf],
  );
  useEffect(
    () =>
      realtime().bus.on('message.new', (raw) => {
        const message = (
          raw as {
            message?: { id?: string; conversation_id?: string; effect_key?: string | null };
          } | null
        )?.message;
        if (message?.conversation_id === id && message.id)
          play(message.id, message.effect_key ?? null);
      }),
    [id, play],
  );
  const voiceMaxS = useConfig('chat.voice_max_seconds', ChatVoiceMaxSchema, CHAT_VOICE_MAX_DEFAULT);
  const imagesMax = useConfig('chat.images_per_message_max', ImagesMaxSchema, IMAGES_MAX_DEFAULT);
  // P-1186 (TRX-960): the shared hook, with the device's copy for first paint.
  const dataSaver = useDataSaver();
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  // ES6 and the chat outbox (P-0883): text written offline waits there; what it then could not
  // send for good comes back as dropped. Read again whenever the outbox changes or runs.
  const waitingCount = useOutboxStore((state) => state.pending);
  const [runs, setRuns] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- read again when the outbox changes
  const queued = useMemo(() => queuedChatMessages(id), [id, waitingCount, runs]);
  const dropped = useChatOutboxStore((state) => state.dropped).filter(
    (item) => item.conversationId === id,
  );
  useEffect(
    () =>
      outbox.onRun((result) => {
        setRuns((n) => n + 1);
        if (result.sent > 0) {
          void queryClient.invalidateQueries({ queryKey: threadKey(id) });
          void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
        }
      }),
    [id, queryClient],
  );
  const [composerError, setComposerError] = useState<string | null>(null);
  const [notLive, setNotLive] = useState(false);
  const [noChat, setNoChat] = useState(false);
  const [actionsFor, setActionsFor] = useState<Message | null>(null);
  const [actionFailed, setActionFailed] = useState<string | null>(null);
  // P-1103: the same functions on every render, so a memoised row redraws only for its own data.
  const refetchThread = useCallback(() => void thread.refetch(), [thread]);
  const openActions = useCallback((message: Parameters<typeof setActionsFor>[0]) => {
    setActionFailed(null);
    setActionsFor(message);
  }, []);
  const [options, setOptions] = useState(false);
  const callsOn = useFlag('calls.enabled');
  const typingSent = useRef(0);
  const typingStop = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const marked = useRef<string | null>(null);

  const name = other?.nickname ?? row?.other_nickname ?? t('chats.hiddenMember');
  const update = useCallback(
    (change: (data: ThreadData | undefined) => ThreadData | undefined) =>
      queryClient.setQueryData<ThreadData>(threadKey(id), change),
    [queryClient, id],
  );

  // The read mark: up to the newest message from the other member, once each, sent directly and
  // dropped on failure (the next view sends it again; the outbox is MOD-08-MOB-04).
  const newest = newestFromOthers(messages, me);
  useEffect(() => {
    if (!newest || !participant || me === null) return;
    if (participant.last_read_message_id === newest.id || marked.current === newest.id) return;
    marked.current = newest.id;
    threadCalls
      .read(id, newest.id)
      .then(() => queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY }))
      .catch(() => {
        marked.current = null;
      });
  }, [newest, participant, me, id, queryClient]);

  // Typing: `typing.start` at most every few seconds while the text changes, `typing.stop` when it
  // pauses, on send and on leaving. Best effort over the socket; nothing is sent while it is down.
  const stopTyping = useCallback(() => {
    clearTimeout(typingStop.current);
    if (typingSent.current === 0) return;
    typingSent.current = 0;
    // The server never answers typing frames, so they go by `notify` (P-1165).
    realtime().notify('typing.stop', { conversation_id: id });
  }, [id]);
  useEffect(() => stopTyping, [stopTyping]);
  const onChangeText = (next: string) => {
    setText(next);
    setComposerError(null);
    const now = Date.now();
    if (next.trim() && now - typingSent.current > TYPING_RESEND_MS) {
      typingSent.current = now;
      realtime().notify('typing.start', { conversation_id: id });
    }
    clearTimeout(typingStop.current);
    typingStop.current = setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  const deliver = async (item: PendingMessage) => {
    setPending((all) => [
      { ...item, status: 'sending', error: null },
      ...all.filter((other) => other.clientMsgId !== item.clientMsgId),
    ]);
    const drop = () =>
      setPending((all) => all.filter((other) => other.clientMsgId !== item.clientMsgId));
    const mark = (status: PendingMessage['status'], error: string | null) =>
      setPending((all) =>
        all.map((other) =>
          other.clientMsgId === item.clientMsgId ? { ...other, status, error } : other,
        ),
      );
    // Photos or a voice note still being processed (409 `media_not_ready`): the same send (same
    // client id and media) is tried again after a wait, a few times, then it is the member's.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await threadCalls.send(id, item);
        update((data) => withMessage(data, result.message));
        play(result.message.id, result.message.effect_key);
        drop();
        void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
        return;
      } catch (thrown) {
        const error = toAppError(thrown);
        const wait = MEDIA_WAITS_MS[attempt];
        if ((!item.images?.length && !item.voice) || !mayBeProcessing(error)) {
          refused(error);
          return;
        }
        if (wait === undefined) {
          mark(
            'failed',
            t(item.voice ? 'chat.voice.stillProcessing' : 'chat.image.stillProcessing'),
          );
          return;
        }
        mark('processing', null);
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (!mounted.current) return;
      }
    }

    function refused(error: ReturnType<typeof toAppError>) {
      const why = errorText(t, error);
      if (item.effectKey && effectRefused(error)) {
        // The effect is not (or no longer) the member's: the message goes back without it.
        drop();
        setText(item.body);
        setImages([...(item.images ?? [])]);
        setComposerError(t('chat.effect.refused'));
        void queryClient.invalidateQueries({ queryKey: EFFECTS_KEY });
        void queryClient.invalidateQueries({ queryKey: ENTITLEMENTS_KEY });
      } else if (error.reason === 'safety_filter' || error.reason === 'entitlement') {
        // Refused for what it says or for the plan: the text goes back, never sent by itself.
        drop();
        setText(item.body);
        setImages([...(item.images ?? [])]);
        setComposerError(error.reason === 'entitlement' ? t('chat.upsell') : why);
        if (error.reason === 'entitlement') setNoChat(true);
      } else if (
        error.reason === 'no_connection' &&
        !item.images?.length &&
        !item.voice &&
        queueChatMessage(id, item) !== null
      ) {
        // The connection went: the text waits in the outbox with its client id (ES6, P-0883).
        drop();
        setRuns((n) => n + 1);
      } else {
        // ES6 (P-0883): why, by `send_failure_t`. Blocked reads like closed (TRX-257).
        const failure = sendFailureOf(error);
        if (failure === 'blocked') setNotLive(true);
        setPending((all) =>
          all.map((other) =>
            other.clientMsgId === item.clientMsgId
              ? {
                  ...other,
                  status: 'failed',
                  error: why,
                  failure,
                  retryAt:
                    failure === 'rate_limited'
                      ? Date.now() + (error.retryAfterSeconds ?? 0) * 1000
                      : null,
                }
              : other,
          ),
        );
      }
    }
  };

  /** A send refused for its effect: 422 on `effect_key`, or 403 without `chat.message_effects`. */
  const effectRefused = (error: ReturnType<typeof toAppError>) =>
    error.reason === 'entitlement' ||
    (error.reason === 'validation' && error.fields.some((field) => field.path === 'effect_key'));

  const send = () => {
    const body = text.trim();
    if ((!body && images.length === 0) || length(text) > textMax) return;
    stopTyping();
    setText('');
    setReplyTo(null);
    const photos = images;
    setImages([]);
    const effect = effectKey;
    setEffectKey(null);
    setTrayOpen(false);
    const draft: PendingMessage = {
      clientMsgId: uuidv7(),
      body,
      replyTo: replyTo?.id ?? null,
      ...(photos.length ? { images: photos } : {}),
      ...(effect ? { effectKey: effect } : {}),
      status: 'sending',
      error: null,
    };
    // Offline, a text waits in the outbox (ES6, P-0883); photos cannot be added offline.
    if (online === false && photos.length === 0 && queueChatMessage(id, draft) !== null) {
      setRuns((n) => n + 1);
      return;
    }
    void deliver(draft);
  };

  const act = async (work: () => Promise<void>) => {
    setActionFailed(null);
    try {
      await work();
    } catch (thrown) {
      setActionFailed(errorText(t, toAppError(thrown)));
    }
  };
  const react = (message: Message, emoji: string) => {
    setActionsFor(null);
    const current = message.reactions.find((reaction) => reaction.user_id === me);
    if (me === null) return;
    void act(async () => {
      if (current?.emoji === emoji) {
        await threadCalls.unreact(message.id);
        update((data) =>
          withReaction(data, { message_id: message.id, user_id: me, emoji: null, at: '' }),
        );
      } else {
        const made = await threadCalls.react(message.id, emoji);
        update((data) => withReaction(data, { ...made, at: made.created_at }));
      }
    });
  };
  const remove = (message: Message) => {
    setActionsFor(null);
    Alert.alert(t('chat.deleteTitle'), t('chat.deleteBody'), [
      { text: t('chat.cancel'), style: 'cancel' },
      {
        text: t('chat.delete'),
        style: 'destructive',
        onPress: () =>
          void act(async () => {
            await threadCalls.remove(message.id);
            update((data) => withDeleted(data, message.id, new Date().toISOString()));
          }),
      },
    ]);
  };

  // P-1295 (TRX-1069): at large text sizes the header's actions (call, details, options) take a
  // second row, right-aligned, so none is pushed past the screen's edge (Options was, on an
  // iPhone SE and a 16 Plus at about 1.5x). At the ordinary size it stays one row.
  const titleRow = (
    <>
      <Button
        label={t('chat.back')}
        variant="ghost"
        testID="chat.back"
        onPress={() => router.back()}
      />
      <Text variant="title" className="flex-1" numberOfLines={1} accessibilityRole="header">
        {name}
      </Text>
      {other?.is_verified ? (
        <Text
          className="text-fg-2"
          accessibilityLabel={t('deck.card.verified')}
          testID="chat.verified"
        >
          {t('deck.card.verifiedMark')}
        </Text>
      ) : null}
    </>
  );
  const actionsRow = (
    <>
      {callsOn ? (
        <Button
          label={t('chat.call')}
          accessibilityLabel={fillMessage(t('chat.callName'), { name })}
          variant="ghost"
          testID="chat.call"
          onPress={() => router.push(`/call/${id}`)}
        />
      ) : null}
      <Button
        label={t('chat.details')}
        accessibilityLabel={fillMessage(t('chat.detailsFor'), { name })}
        variant="ghost"
        testID="chat.details"
        onPress={() => router.push(`/chat/${id}/details`)}
      />
      {otherId ? (
        <Button
          label={t('chat.options')}
          accessibilityLabel={fillMessage(t('chat.optionsFor'), { name })}
          variant="ghost"
          testID="chat.options"
          onPress={() => setOptions((open) => !open)}
        />
      ) : null}
    </>
  );
  const header = twoRowHeader ? (
    <View className="gap-1 border-b border-border px-4 py-2" testID="chat.header">
      <View className="flex-row items-center gap-3">{titleRow}</View>
      <View className="flex-row flex-wrap justify-end gap-2" testID="chat.headerActions">
        {actionsRow}
      </View>
    </View>
  ) : (
    <View
      className="flex-row items-center gap-3 border-b border-border px-4 py-2"
      testID="chat.header"
    >
      {titleRow}
      {actionsRow}
    </View>
  );
  const optionsMenu =
    options && otherId ? (
      <View className="gap-2 border-b border-border px-4 py-3" testID="chat.optionsMenu">
        <Button
          label={fillMessage(t('chat.report'), { name })}
          variant="secondary"
          testID="chat.report"
          onPress={() => {
            setOptions(false);
            handOffSheet(otherId, { name });
            router.push({
              pathname: '/report/[userId]',
              params: { userId: otherId, context: 'chat_actions' },
            });
          }}
        />
        <Button
          label={fillMessage(t('chat.block'), { name })}
          variant="secondary"
          testID="chat.block"
          onPress={() => {
            setOptions(false);
            handOffSheet(otherId, { name });
            router.push({
              pathname: '/block/[userId]',
              params: { userId: otherId, surface: 'chat_actions' },
            });
          }}
        />
      </View>
    ) : null;
  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D9">
      <Stack.Screen options={{ headerShown: false }} />
      {header}
      {optionsMenu}
      {body}
    </SafeAreaView>
  );

  if (threadLoad.waiting) {
    return frame(
      <View className="gap-3 p-4" testID="chat.loading">
        <Skeleton className="h-10 w-2/3 rounded" />
        <Skeleton className="h-10 w-1/2 self-end rounded" />
        <Skeleton className="h-10 w-3/5 rounded" />
      </View>,
    );
  }
  if (threadLoad.error && messages.length === 0) {
    const reason = threadLoad.error.reason;
    return frame(
      <View className="gap-3 p-4">
        <ErrorText testID="chat.error">
          {reason === 'not_found' ? t('chat.unavailable') : errorText(t, threadLoad.error)}
        </ErrorText>
        {reason === 'not_found' ? null : (
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="chat.retry"
            onPress={threadLoad.retry}
          />
        )}
      </View>,
    );
  }

  const isClosed = closed !== null || notLive || participant?.state === 'closed';
  const readOnly = participant?.state === 'read_only' ? participant.read_only_reason : null;
  const noFullChat = noChat || entitlements.data?.entitlements['chat.full'] === false;
  const seen = seenMessageId(messages, watermark, me);
  const byId = new Map(messages.map((message) => [message.id, message]));
  const quoteOf = (replyId: string | null) => {
    if (!replyId) return null;
    const quoted = byId.get(replyId);
    return quoted ? messageText(t, quoted) : t('chat.earlierMessage');
  };
  const rows: Row[] = [
    ...pending.map((item) => ({ pending: item })),
    ...[...queued].reverse().map((item) => ({
      pending: { ...queuedText(item), status: 'queued' as const, error: null },
    })),
    ...dropped.map((item) => ({
      pending: {
        ...item.text,
        status: 'failed' as const,
        error: item.error ? errorText(t, item.error) : null,
        failure: item.error ? sendFailureOf(item.error) : ('other' as const),
        retryAt: null,
      },
    })),
    ...messages.map((message) => ({ message })),
  ];
  // Delete (ES6): out of the outbox if it waits there, and off the screen either way.
  const discard = (item: PendingMessage) => {
    if (item.status === 'queued') outbox.discard(item.clientMsgId);
    forgetDropped(item.clientMsgId);
    setPending((all) => all.filter((other) => other.clientMsgId !== item.clientMsgId));
    setRuns((n) => n + 1);
  };
  const tooLong = length(text) > textMax;

  const sendDisabled =
    (!text.trim() && images.length === 0) || tooLong || (online === false && images.length > 0);
  // P-1249: at the largest text sizes, with the keyboard up, Send joins the tool row too (an
  // iPhone SE at accessibility XXXL still left the thread no room with a full-width Send).
  // P-1295: at large text sizes the tools stay folded even with the keyboard down. Unfolded, they
  // and the field left an iPhone SE's thread 64 pt, and a message spilled under the header.
  const foldTools = (keyboardShown || fontScale >= LARGE_TEXT_SCALE) && !voiceOpen;
  const sendInRow = keyboardShown && !voiceOpen && fontScale >= LARGE_TEXT_SCALE;
  const effectLabel = effectKey
    ? fillMessage(t('chat.effect.chosen'), {
        name: effectName(t, effects.find((e) => e.key === effectKey) ?? { key: effectKey }),
      })
    : t('chat.effect.open');
  const composer = () => {
    if (isClosed) {
      return (
        <Text muted className="p-4 text-center" testID="chat.closed">
          {t('chat.closed')}
        </Text>
      );
    }
    if (readOnly) {
      return (
        <Text muted className="p-4 text-center" testID="chat.readOnly">
          {t(`chats.readOnly.${readOnly}`)}
        </Text>
      );
    }
    if (noFullChat) {
      return (
        <View className="gap-2 p-4">
          <Text muted className="text-center" testID="chat.upsell">
            {composerError ?? t('chat.upsell')}
          </Text>
          {/* P-1436: full chat comes with Premium; below the Black Badge, B0 has no button yet. */}
          <UpsellButton
            upsell={entitlements.data?.is_verified ? planUpsell('premium') : 'B0'}
            testID="chat.upsell.button"
          />
        </View>
      );
    }
    return (
      <View className="gap-2 border-t border-border p-3">
        {replyTo ? (
          <View className="flex-row items-center gap-2" testID="chat.replying">
            <Text variant="caption" muted className="flex-1" numberOfLines={1}>
              {fillMessage(t('chat.replyingTo'), { text: messageText(t, replyTo) })}
            </Text>
            <Button
              label={t('chat.cancel')}
              variant="ghost"
              testID="chat.replyCancel"
              onPress={() => setReplyTo(null)}
            />
          </View>
        ) : null}
        {online === false ? (
          <Text variant="caption" muted testID="chat.offline">
            {t('chat.offline')}
          </Text>
        ) : null}
        {/* P-1249 (TRX-1023): with the keyboard up the three tools fold into one row of icon
            buttons (each with its full label and a 44 pt target), so on a small screen the
            thread keeps its room; the effect tray and the recorder still open in full. */}
        {foldTools ? (
          <View className="flex-row flex-wrap items-center gap-2" testID="chat.tools">
            {sendInRow ? (
              <ComposerTool
                icon="send"
                label={t('chat.send')}
                testID="chat.send"
                disabled={sendDisabled}
                onPress={send}
              />
            ) : null}
            {effects.length > 0 ? (
              <ComposerTool
                icon="zap"
                label={effectLabel}
                testID="chat.effects"
                onPress={() => setTrayOpen((open) => !open)}
              />
            ) : null}
            <ComposerTool
              icon="mic"
              label={t('chat.voice.open')}
              testID="chat.voice.open"
              disabled={online === false}
              onPress={() => setVoiceOpen(true)}
            />
            <ImageAttach
              compact
              images={images}
              max={imagesMax}
              disabled={online === false}
              onAdd={(mediaId) => setImages((now) => [...now, mediaId])}
              onRemove={(at) => setImages((now) => now.filter((_, index) => index !== at))}
            />
          </View>
        ) : null}
        {foldTools && trayOpen && effects.length > 0 ? (
          <EffectTray
            effects={effects}
            selected={effectKey}
            onSelect={(key) => {
              setEffectKey(key);
              setTrayOpen(false);
            }}
          />
        ) : null}
        {foldTools ? null : (
          <>
            {effects.length > 0 ? (
              <View className="gap-2">
                <Button
                  label={effectLabel}
                  variant="ghost"
                  testID="chat.effects"
                  onPress={() => setTrayOpen((open) => !open)}
                />
                {trayOpen ? (
                  <EffectTray
                    effects={effects}
                    selected={effectKey}
                    onSelect={(key) => {
                      setEffectKey(key);
                      setTrayOpen(false);
                    }}
                  />
                ) : null}
              </View>
            ) : null}
            {voiceOpen ? (
              <VoiceRecorder
                kind="chat_voice"
                capMs={voiceMaxS * 1000}
                online={online !== false}
                testID="chat.voice"
                onCancel={() => setVoiceOpen(false)}
                onUploaded={(mediaId) => {
                  setVoiceOpen(false);
                  stopTyping();
                  const reply = replyTo?.id ?? null;
                  setReplyTo(null);
                  void deliver({
                    clientMsgId: uuidv7(),
                    body: '',
                    replyTo: reply,
                    voice: mediaId,
                    status: 'sending',
                    error: null,
                  });
                }}
              />
            ) : (
              <Button
                label={t('chat.voice.open')}
                variant="ghost"
                testID="chat.voice.open"
                disabled={online === false}
                onPress={() => setVoiceOpen(true)}
              />
            )}
            <ImageAttach
              images={images}
              max={imagesMax}
              disabled={online === false}
              onAdd={(mediaId) => setImages((now) => [...now, mediaId])}
              onRemove={(at) => setImages((now) => now.filter((_, index) => index !== at))}
            />
          </>
        )}
        <TextField
          label={t('chat.message')}
          value={text}
          onChangeText={onChangeText}
          multiline
          testID="d9-msg"
          hint={
            length(text) > textMax * 0.8
              ? fillMessage(t('intro.count'), { count: length(text), max: textMax })
              : null
          }
          error={
            tooLong
              ? fillMessage(t('error.field.too_long'), { label: t('chat.message'), max: textMax })
              : composerError
          }
        />
        {sendInRow ? null : (
          <Button
            label={t('chat.send')}
            testID="chat.send"
            disabled={sendDisabled}
            onPress={send}
          />
        )}
      </View>
    );
  };

  return frame(
    <KeyboardSafe>
      {playing ? (
        <EffectPlayer key={playing.id} animationRef={playing.ref} onDone={() => setPlaying(null)} />
      ) : null}
      <FlatList
        inverted
        className="flex-1"
        testID="chat.list"
        data={rows}
        keyExtractor={(item) => ('pending' in item ? item.pending.clientMsgId : item.message.id)}
        ListEmptyComponent={
          <Text muted className="p-6 text-center" testID="chat.empty">
            {fillMessage(t('chat.empty'), { name })}
          </Text>
        }
        ListHeaderComponent={
          typing ? (
            <Text
              variant="caption"
              muted
              className="px-4 py-1"
              accessibilityLiveRegion="polite"
              testID="chat.typing"
            >
              {fillMessage(t('chat.typing'), { name })}
            </Text>
          ) : undefined
        }
        ListFooterComponent={
          thread.hasNextPage ? (
            <View className="p-3">
              <Button
                label={t('chat.earlier')}
                variant="secondary"
                testID="chat.earlier"
                disabled={thread.isFetchingNextPage || online === false}
                onPress={() => void thread.fetchNextPage()}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item }) =>
          'pending' in item ? (
            <PendingRow
              pending={item.pending}
              onRetry={(again) => {
                forgetDropped(again.clientMsgId);
                void deliver({ ...again, failure: null, retryAt: null });
              }}
              onDelete={discard}
              onSeeWhy={() => router.push('/account/restricted')}
            />
          ) : (
            <MessageRow
              message={item.message}
              mine={me !== null && item.message.sender_id === me}
              senderName={item.message.sender_id === me ? t('chat.you') : name}
              time={rowTime(item.message.created_at, thread.dataUpdatedAt, locale)}
              quoted={quoteOf(item.message.reply_to_id)}
              seen={seen === item.message.id}
              me={me}
              dataSaver={dataSaver}
              onBroken={refetchThread}
              onActions={openActions}
            />
          )
        }
      />
      {actionFailed ? (
        <View className="px-4">
          <ErrorText testID="chat.actionFailed">{actionFailed}</ErrorText>
        </View>
      ) : null}
      {actionsFor ? (
        <View className="gap-2 border-t border-border p-3" testID="chat.actionsMenu">
          {isClosed || readOnly ? null : (
            <View className="flex-row flex-wrap gap-2" accessibilityRole="menu">
              {reactionSet.map((emoji) => (
                <Pressable
                  key={emoji}
                  accessibilityRole="button"
                  accessibilityLabel={fillMessage(t('chat.reactWith'), { emoji })}
                  className="min-h-touch justify-center rounded-full bg-surface px-3 py-2"
                  testID={`chat.react.${emoji}`}
                  onPress={() => react(actionsFor, emoji)}
                >
                  <Text>{emoji}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {isClosed || readOnly || noFullChat ? null : (
            <Button
              label={t('chat.reply')}
              variant="secondary"
              testID="chat.reply"
              onPress={() => {
                setReplyTo(actionsFor);
                setActionsFor(null);
              }}
            />
          )}
          {actionsFor.body ? (
            <Button
              label={t('chat.copy')}
              variant="secondary"
              testID="chat.copy"
              onPress={() => {
                const body = actionsFor.body ?? '';
                setActionsFor(null);
                void Clipboard.setStringAsync(body);
              }}
            />
          ) : null}
          {actionsFor.sender_id === me ? (
            <Button
              label={t('chat.delete')}
              variant="secondary"
              testID="chat.delete"
              onPress={() => remove(actionsFor)}
            />
          ) : null}
          <Button
            label={t('chat.cancel')}
            variant="ghost"
            testID="chat.actionsClose"
            onPress={() => setActionsFor(null)}
          />
        </View>
      ) : null}
      {composer()}
    </KeyboardSafe>,
  );
}
