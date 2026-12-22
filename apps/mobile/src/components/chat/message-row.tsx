import { Button, Text } from '@1minitman/ui-native';
import { Pressable, View } from 'react-native';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { reactionCounts, type Message } from '@/lib/thread';

/** A message the member sent that the server has not taken yet, or refused. */
export interface PendingMessage {
  clientMsgId: string;
  body: string;
  replyTo: string | null;
  status: 'sending' | 'failed';
  error: string | null;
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
 */
export const MessageRow = ({
  message,
  mine,
  senderName,
  time,
  quoted,
  seen,
  me,
  onActions,
}: {
  message: Message;
  mine: boolean;
  senderName: string;
  time: string;
  quoted: string | null;
  seen: boolean;
  me: string | null;
  onActions: (message: Message) => void;
}) => {
  const t = useTranslate();
  const text = messageText(t, message);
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
  return (
    <View className={`px-4 py-1 ${mine ? 'items-end' : 'items-start'}`}>
      {warned ? (
        <Text variant="caption" className="mb-1 max-w-[85%]" testID={`chat.warned.${message.id}`}>
          {t('chat.warned')}
        </Text>
      ) : null}
      <Pressable
        className={`max-w-[85%] rounded-lg px-3 py-2 ${mine ? 'bg-inverse-bg' : 'bg-surface'}`}
        accessible
        accessibilityLabel={label}
        accessibilityHint={message.deleted_at ? undefined : t('chat.actionsHint')}
        accessibilityActions={
          message.deleted_at ? undefined : [{ name: 'longpress', label: t('chat.actions') }]
        }
        onAccessibilityAction={() => onActions(message)}
        onLongPress={message.deleted_at ? undefined : () => onActions(message)}
        testID={`chat.msg.${message.id}`}
      >
        {quoted !== null ? (
          <Text
            variant="caption"
            muted
            numberOfLines={2}
            className="mb-1 border-l-2 border-border pl-2"
            testID={`chat.quote.${message.id}`}
          >
            {quoted}
          </Text>
        ) : null}
        <Text
          muted={Boolean(message.deleted_at)}
          className={mine && !message.deleted_at ? 'text-inverse-fg' : undefined}
        >
          {text}
        </Text>
      </Pressable>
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

/** A message on its way, or refused with the reason and Retry (no connection, 429, 5xx). */
export const PendingRow = ({
  pending,
  onRetry,
}: {
  pending: PendingMessage;
  onRetry: (pending: PendingMessage) => void;
}) => {
  const t = useTranslate();
  const failed = pending.status === 'failed';
  return (
    <View className="items-end px-4 py-1" testID={`chat.pending.${pending.clientMsgId}`}>
      <View className="max-w-[85%] rounded-lg bg-inverse-bg px-3 py-2 opacity-70">
        <Text className="text-inverse-fg">{pending.body}</Text>
      </View>
      <Text
        variant="caption"
        muted={!failed}
        accessibilityLiveRegion="polite"
        testID={`chat.pending.status.${pending.clientMsgId}`}
      >
        {failed ? (pending.error ?? t('chat.notSent')) : t('chat.sending')}
      </Text>
      {failed ? (
        <Button
          label={t('common.retry')}
          variant="ghost"
          testID={`chat.retry.${pending.clientMsgId}`}
          onPress={() => onRetry(pending)}
        />
      ) : null}
    </View>
  );
};
