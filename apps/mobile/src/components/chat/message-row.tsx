import { Button, Text } from '@1minitman/ui-native';
import { memo, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { ImageGrid } from '@/components/chat/chat-images';
import { EffectTag, effectName } from '@/components/chat/effects';
import { VoicePlayer } from '@/components/chat/voice-note';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { canTryAgain, type SendFailure } from '@/lib/chat-outbox';
import { reactionCounts, type Message } from '@/lib/thread';

/** A message the member sent that the server has not taken yet, or refused. */
export interface PendingMessage {
  clientMsgId: string;
  body: string;
  replyTo: string | null;
  /** Uploaded photos (P-0817), sent as an image message. */
  images?: readonly string[];
  /** An uploaded voice note (P-0863), sent as a voice message. */
  voice?: string;
  /** A message effect (P-0836). */
  effectKey?: string | null;
  /**
   * `processing`: the API may still be getting a photo ready, so the send is tried again.
   * `queued`: written offline (or the connection was lost), waiting in the outbox (P-0883).
   */
  status: 'sending' | 'processing' | 'failed' | 'queued';
  error: string | null;
  /** Why it failed, as ES6 shows it (`send_failure_t`, P-0883); absent means `other`. */
  failure?: SendFailure | null;
  /** `rate_limited`: when Try again may be pressed again (ms since the epoch). */
  retryAt?: number | null;
}

const KIND_KEYS = {
  voice: 'chat.kind.voice',
  image: 'chat.kind.image',
  date_invite: 'chat.kind.dateInvite',
} as const;

/** What a message says as text: its body, or a line for a kind D9 does not show yet (P-0817). */
export const messageText = (
  t: ReturnType<typeof useTranslate>,
  message: Pick<Message, 'kind' | 'body' | 'deleted_at'>,
): string => {
  if (message.deleted_at) return t('chat.deleted');
  if (message.kind === 'voice' || message.kind === 'image' || message.kind === 'date_invite') {
    return message.body
      ? `${t(KIND_KEYS[message.kind])}: ${message.body}`
      : t(KIND_KEYS[message.kind]);
  }
  return message.body ?? '';
};

/**
 * One message in D9: the reply it quotes, the body (member text is shown as text, never linked,
 * rule 23), the in-chat warning for a `warned` message from the other member (rule 14), the
 * reactions, the time, and "Seen" under the viewer's newest read message (Gold). A server message
 * (`system`, `intro_recap`) is a centred line. Long press (or the screen reader's action) opens the
 * message actions. The whole row reads as one item with sender and time (plan §7 D9).
 *
 * P-1274 (survey P-1264 G1): a voice note's Play button and a photo's load button are controls of
 * their own, so a bubble with media is not one accessible item (that would hide them from the
 * screen reader). Its summary (sender, time, text, Seen and the message actions) is a separate
 * element laid over the bubble, the bubble's own text is hidden from the reader (the summary says
 * it), and the controls follow it. Long press still opens the actions anywhere on the bubble.
 */
const MessageRowView = ({
  message,
  mine,
  senderName,
  time,
  quoted,
  seen,
  me,
  onActions,
  dataSaver = false,
  onBroken = () => undefined,
}: {
  message: Message;
  mine: boolean;
  senderName: string;
  time: string;
  quoted: string | null;
  seen: boolean;
  me: string | null;
  onActions: (message: Message) => void;
  /** Data saver (P-0817): photos load on tap. */
  dataSaver?: boolean;
  /** A photo failed to load (its signed address expired): read the thread again. */
  onBroken?: () => void;
}) => {
  const t = useTranslate();
  const text = messageText(t, message);
  const photos = message.kind === 'image' && !message.deleted_at;
  const voice = message.kind === 'voice' && !message.deleted_at;
  const media = photos || voice;
  if (message.kind === 'system' || message.kind === 'intro_recap') {
    return (
      <View className="items-center px-6 py-2" testID={`chat.msg.${message.id}`}>
        <Text variant="caption" muted className="text-center">
          {text}
        </Text>
      </View>
    );
  }
  const warned = !mine && message.safety_verdict === 'warned' && !message.deleted_at;
  const reactions = reactionCounts(message.reactions, me);
  const label = [senderName, time, text, seen ? t('chat.seen') : null].filter(Boolean).join(', ');
  const summary = {
    accessibilityRole: 'text' as const,
    accessibilityLabel: label,
    accessibilityHint: message.deleted_at ? undefined : t('chat.actionsHint'),
    accessibilityActions: message.deleted_at
      ? undefined
      : [{ name: 'longpress', label: t('chat.actions') }],
    onAccessibilityAction: () => onActions(message),
  };
  // P-1274: with media, the bubble's text is said by the summary, not read a second time.
  const hideText = media
    ? { importantForAccessibility: 'no' as const, accessibilityElementsHidden: true }
    : {};
  return (
    <View className={`px-4 py-1 ${mine ? 'items-end' : 'items-start'}`}>
      {warned ? (
        <Text variant="caption" className="mb-1 max-w-[85%]" testID={`chat.warned.${message.id}`}>
          {t('chat.warned')}
        </Text>
      ) : null}
      <Pressable
        className={`max-w-[85%] rounded-lg px-3 py-2 ${mine ? 'bg-inverse-bg' : 'bg-surface'}`}
        accessible={!media}
        {...(media ? {} : summary)}
        onLongPress={message.deleted_at ? undefined : () => onActions(message)}
        testID={`chat.msg.${message.id}`}
      >
        {media ? (
          <View
            className="absolute inset-0"
            pointerEvents="none"
            accessible
            {...summary}
            testID={`chat.summary.${message.id}`}
          />
        ) : null}
        {quoted !== null ? (
          <Text
            variant="caption"
            muted
            numberOfLines={2}
            className="mb-1 border-l-2 border-border pl-2"
            {...hideText}
            testID={`chat.quote.${message.id}`}
          >
            {quoted}
          </Text>
        ) : null}
        {photos ? (
          <ImageGrid
            message={message}
            dataSaver={dataSaver}
            onBroken={onBroken}
            from={mine ? null : senderName}
          />
        ) : null}
        {voice ? (
          <VoicePlayer
            url={message.attachments[0]?.url ?? null}
            durationMs={message.attachments[0]?.duration_ms ?? null}
            label={
              mine ? t('chat.voice.mine') : fillMessage(t('chat.voice.label'), { name: senderName })
            }
            testID={`chat.voice.${message.id}`}
          />
        ) : null}
        {media && !message.body ? null : (
          <Text
            muted={Boolean(message.deleted_at)}
            className={mine && !message.deleted_at ? 'text-inverse-fg' : undefined}
            {...hideText}
          >
            {media ? message.body : text}
          </Text>
        )}
      </Pressable>
      {message.effect_key && !message.deleted_at ? (
        <EffectTag
          name={effectName(t, { key: message.effect_key })}
          testID={`chat.effect.${message.id}`}
        />
      ) : null}
      {reactions.length > 0 ? (
        <View className="mt-1 flex-row gap-1" testID={`chat.reactions.${message.id}`}>
          {reactions.map((reaction) => (
            <Text
              key={reaction.emoji}
              variant="caption"
              className={`rounded-full px-1.5 ${reaction.mine ? 'bg-border' : 'bg-surface'}`}
              accessibilityLabel={fillMessage(t('chat.reactionCount'), {
                emoji: reaction.emoji,
                count: reaction.count,
              })}
            >
              {reaction.count > 1 ? `${reaction.emoji} ${reaction.count}` : reaction.emoji}
            </Text>
          ))}
        </View>
      ) : null}
      <Text
        variant="caption"
        muted
        className="mt-0.5"
        importantForAccessibility="no"
        accessibilityElementsHidden
        testID={`chat.time.${message.id}`}
      >
        {seen ? `${time} · ${t('chat.seen')}` : time}
      </Text>
    </View>
  );
};

/** P-1103 (survey P-1097 item 2a): redrawn only when its own props change. */
export const MessageRow = memo(MessageRowView);

/** The seconds until `at`, counted down while the row is on screen; 0 once it has passed. */
const useSecondsUntil = (at: number | null | undefined) => {
  const left = () => (at ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0);
  const [seconds, setSeconds] = useState(left);
  useEffect(() => {
    if (!at) return;
    const timer = setInterval(() => {
      const next = Math.max(0, Math.ceil((at - Date.now()) / 1000));
      setSeconds(next);
      if (next === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [at]);
  return at ? seconds : left();
};

const FAILURE_KEYS = {
  no_connection: 'chat.failed.noConnection',
  blocked: 'chat.failed.blocked',
  restricted: 'chat.failed.restricted',
} as const;

/**
 * A message on its way, waiting offline, or not sent (ES6, P-0883): each state says so in words,
 * never colour alone. Not sent: why (`send_failure_t`), Try again (not when blocked or restricted;
 * after the wait when rate limited), See why (restricted, AS1) and Delete, always.
 */
export const PendingRow = ({
  pending,
  onRetry,
  onDelete,
  onSeeWhy,
}: {
  pending: PendingMessage;
  onRetry: (pending: PendingMessage) => void;
  onDelete?: (pending: PendingMessage) => void;
  onSeeWhy?: () => void;
}) => {
  const t = useTranslate();
  const failed = pending.status === 'failed';
  const failure = pending.failure ?? 'other';
  const wait = useSecondsUntil(failed && failure === 'rate_limited' ? pending.retryAt : null);
  const status = (() => {
    if (pending.status === 'queued') return t('chat.waiting');
    if (pending.status === 'processing') {
      return t(pending.voice ? 'chat.voice.processing' : 'chat.image.processing');
    }
    if (!failed) return t('chat.sending');
    if (failure === 'rate_limited') {
      return wait > 0
        ? fillMessage(t('chat.failed.rateLimited'), { seconds: wait })
        : t('chat.notSent');
    }
    if (failure in FAILURE_KEYS) return t(FAILURE_KEYS[failure as keyof typeof FAILURE_KEYS]);
    return pending.error ?? t('chat.notSent');
  })();
  return (
    <View className="items-end px-4 py-1" testID={`chat.pending.${pending.clientMsgId}`}>
      <View className="max-w-[85%] rounded-lg bg-inverse-bg px-3 py-2 opacity-70">
        {pending.voice ? (
          <Text className="text-inverse-fg" testID={`chat.pending.voice.${pending.clientMsgId}`}>
            {t('chat.voice.pending')}
          </Text>
        ) : null}
        {pending.images?.length ? (
          <Text className="text-inverse-fg" testID={`chat.pending.photos.${pending.clientMsgId}`}>
            {fillMessage(t('chat.image.countLabel'), { count: pending.images.length })}
          </Text>
        ) : null}
        {pending.body ? <Text className="text-inverse-fg">{pending.body}</Text> : null}
      </View>
      <Text
        variant="caption"
        muted={!failed}
        accessibilityLiveRegion="polite"
        testID={`chat.pending.status.${pending.clientMsgId}`}
      >
        {status}
      </Text>
      {failed || pending.status === 'queued' ? (
        <View className="flex-row gap-2">
          {failed && canTryAgain(failure) ? (
            <Button
              label={t('common.retry')}
              variant="ghost"
              disabled={wait > 0}
              testID={`chat.retry.${pending.clientMsgId}`}
              onPress={() => onRetry(pending)}
            />
          ) : null}
          {failed && failure === 'restricted' && onSeeWhy ? (
            <Button
              label={t('chat.failed.seeWhy')}
              variant="ghost"
              testID={`chat.seeWhy.${pending.clientMsgId}`}
              onPress={onSeeWhy}
            />
          ) : null}
          {onDelete ? (
            <Button
              label={t('chat.delete')}
              variant="ghost"
              testID={`chat.discard.${pending.clientMsgId}`}
              onPress={() => onDelete(pending)}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
};
