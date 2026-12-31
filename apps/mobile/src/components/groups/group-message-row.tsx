import { memo } from 'react';
import { Text } from '@1minitman/ui-native';
import { Pressable, View } from 'react-native';
import { messageText } from '@/components/chat/message-row';
import { fillMessage } from '@/lib/format';
import type { GroupMessage } from '@/lib/group-room';
import { useTranslate } from '@/lib/i18n';

/**
 * What a group message says as text. A server message (`system`) has no body: the one the server
 * writes today shares a meet-up (MOD-13's card, not built on mobile), so it reads as that.
 */
export const groupMessageText = (t: ReturnType<typeof useTranslate>, item: GroupMessage) =>
  item.kind === 'system' && !item.body && !item.deleted_at
    ? t(item.meetup_id ? 'groups.room.meetup' : 'groups.room.system')
    : messageText(t, item);

/**
 * One message in D13: the sender's name over someone else's message, the reply it quotes, the body
 * (shown as text, never linked), "Pinned", the reactions (a summary; which is the viewer's is
 * marked) and the time. A server message is a centred line. Long press (or the screen reader's
 * action) opens the message actions; a deleted message has none. The row reads as one item.
 */
const GroupMessageRowView = ({
  item,
  mine,
  senderName,
  time,
  quoted,
  onActions,
}: {
  item: GroupMessage;
  mine: boolean;
  senderName: string;
  time: string;
  quoted: string | null;
  onActions: (item: GroupMessage) => void;
}) => {
  const t = useTranslate();
  const text = groupMessageText(t, item);
  if (item.kind === 'system' || item.kind === 'intro_recap') {
    return (
      <View className="items-center px-6 py-2" testID={`group.msg.${item.id}`}>
        <Text variant="caption" muted className="text-center">
          {text}
        </Text>
      </View>
    );
  }
  const pinned = item.is_pinned && !item.deleted_at;
  const label = [senderName, time, pinned ? t('groups.room.pinned') : null, text]
    .filter(Boolean)
    .join(', ');
  return (
    <View className={`px-4 py-1 ${mine ? 'items-end' : 'items-start'}`}>
      {mine ? null : (
        <Text
          variant="caption"
          muted
          className="mb-0.5"
          importantForAccessibility="no"
          accessibilityElementsHidden
          testID={`group.sender.${item.id}`}
        >
          {senderName}
        </Text>
      )}
      <Pressable
        className={`max-w-[85%] rounded-lg px-3 py-2 ${mine ? 'bg-inverse-bg' : 'bg-surface'}`}
        accessible
        accessibilityRole="text"
        accessibilityLabel={label}
        accessibilityHint={item.deleted_at ? undefined : t('chat.actionsHint')}
        accessibilityActions={
          item.deleted_at ? undefined : [{ name: 'longpress', label: t('chat.actions') }]
        }
        onAccessibilityAction={() => onActions(item)}
        onLongPress={item.deleted_at ? undefined : () => onActions(item)}
        testID={`group.msg.${item.id}`}
      >
        {quoted !== null ? (
          <Text
            variant="caption"
            muted
            numberOfLines={2}
            className="mb-1 border-l-2 border-border pl-2"
            testID={`group.quote.${item.id}`}
          >
            {quoted}
          </Text>
        ) : null}
        <Text
          muted={Boolean(item.deleted_at)}
          className={mine && !item.deleted_at ? 'text-inverse-fg' : undefined}
        >
          {text}
        </Text>
      </Pressable>
      {item.reactions.length > 0 && !item.deleted_at ? (
        <View className="mt-1 flex-row gap-1" testID={`group.reactions.${item.id}`}>
          {item.reactions.map((reaction) => (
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
        testID={`group.time.${item.id}`}
      >
        {pinned ? `${time} · ${t('groups.room.pinned')}` : time}
      </Text>
    </View>
  );
};

/** P-1103 (survey P-1097 item 2a): redrawn only when its own props change. */
export const GroupMessageRow = memo(GroupMessageRowView);
