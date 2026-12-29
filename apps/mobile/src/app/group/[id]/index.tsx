import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, FlatList, Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PendingRow, type PendingMessage } from '@/components/chat/message-row';
import { ErrorText } from '@/components/feedback';
import { GroupMessageRow, groupMessageText } from '@/components/groups/group-message-row';
import { sendFailureOf } from '@/lib/chat-outbox';
import { rowTime } from '@/lib/chats';
import { useConfig } from '@/lib/config';
import { toAppError, waitEndsAt } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import {
  GROUP_MESSAGE_MAX_DEFAULT,
  GroupMessageMaxSchema,
  GroupReactionSetSchema,
  groupKey,
  groupMessagesKey,
  groupRoomCalls,
  groupUnavailable,
  newestGroupFromOthers,
  postBlock,
  withGroupDeleted,
  withGroupMessage,
  withGroupReactions,
  withoutMyReaction,
  type GroupDetail,
  type GroupMessage,
  type GroupMessagesData,
} from '@/lib/group-room';
import { errorText, useTranslate } from '@/lib/i18n';
import { uuidv7 } from '@/lib/id';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import { useGroupRoom } from '@/lib/use-group-room';
import { usePreferencesStore } from '@/stores/preferences';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { handOffSheet } from '@/lib/safety';

const length = (text: string) => Array.from(text.trim()).length;

type Row = { pending: PendingMessage } | { item: GroupMessage };

const POST_BLOCK_KEYS = {
  paused: 'groups.room.paused',
  admins_only: 'groups.room.adminsOnly',
  needs_premium: 'groups.room.upsell',
} as const;

/**
 * D13 a group's room (MOD-12-MOB-03, P-0868). The header names the group with its topic and member
 * count. An active member sees the pinned strip (GAP-MOD12-38) and the messages, newest at the
 * bottom with earlier ones on request; each reads as one item with sender and time. The composer
 * `d13-msg` (at most `groups.message_max_chars`) sends with a client id, so Retry replays safely; a
 * `safety_filter` refusal keeps the text and is never sent again by itself; nothing is queued
 * offline. Who may post follows rule 10 (`postBlock`, from `/me/entitlements`, GAP-MOD12-49):
 * otherwise the reason shows in its place. Long press: one reaction from `groups.reaction_set`
 * (hidden while it is unset, GAP-MOD12-36), Reply, Copy (written, never read), Delete (own, or as
 * the owner or an admin) and Report (someone else's: `group_message`, from `chat_actions`;
 * coordinator, 23 Dec 2026), and Block {name} (someone else's: H4 with surface `group`; store S18,
 * P-1194; the server then hides the pair from each other in Groups, rule 19). Opening reads the room up to its newest message, which clears the
 * unread count D12 shows. Anyone not an active member sees the group's description and rules and
 * Join (`public`), Request to join (`ask`, then "Request sent"), or that it is invite-only; never
 * its messages (coordinator, 23 Dec 2026). Not here: pinning and the other admin
 * tools, meet-up cards (MOD-13), photos and voice (groups send text only). "About" opens D13A (P-0869).
 */
export default function GroupRoomScreen() {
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
  const { detail, messages, pinned, items, member, refreshLists } = useGroupRoom(id);
  const textMax = useConfig(
    'groups.message_max_chars',
    GroupMessageMaxSchema,
    GROUP_MESSAGE_MAX_DEFAULT,
  );
  const reactionSet = useConfig('groups.reaction_set', GroupReactionSetSchema, null);

  const [text, setText] = useState('');
  const [replyTo, setReplyTo] = useState<GroupMessage | null>(null);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [actionsFor, setActionsFor] = useState<GroupMessage | null>(null);
  const [actionFailed, setActionFailed] = useState<string | null>(null);
  // P-1103: the same function on every render, so a memoised row redraws only for its own data.
  const openActions = useCallback((target: Parameters<typeof setActionsFor>[0]) => {
    setActionFailed(null);
    setActionsFor(target);
  }, []);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const marked = useRef<string | null>(null);

  const group = detail.data;
  const my = group?.my ?? null;
  const update = useCallback(
    (change: (data: GroupMessagesData | undefined) => GroupMessagesData | undefined) =>
      queryClient.setQueryData<GroupMessagesData>(groupMessagesKey(id), change),
    [queryClient, id],
  );
  const setMembership = (membership: GroupDetail['my']) =>
    queryClient.setQueryData<GroupDetail>(groupKey(id), (data) =>
      data ? { ...data, my: membership } : data,
    );

  // The read position: up to the newest message from someone else, once each, while unread; dropped
  // on failure (the next view sends it again).
  const newest = newestGroupFromOthers(items, me);
  const unread =
    my !== null &&
    newest !== null &&
    (my.unread_count > 0 || !my.last_read_at || my.last_read_at < newest.created_at);
  useEffect(() => {
    if (!member || !newest || !unread || marked.current === newest.id) return;
    marked.current = newest.id;
    groupRoomCalls
      .read(id, newest.id)
      .then(() => {
        setMembership(my && { ...my, unread_count: 0, last_read_at: newest.created_at });
        void refreshLists();
      })
      .catch(() => {
        marked.current = null;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per newest message
  }, [member, newest?.id, unread, id]);

  // Messages refused as not a member (left, removed or banned meanwhile): read the group again.
  const lostMembership =
    messages.error !== null && toAppError(messages.error).reason === 'group_role_required';
  useEffect(() => {
    if (lostMembership) void detail.refetch();
  }, [lostMembership, detail]);

  const deliver = async (draft: PendingMessage) => {
    setPending((all) => [
      { ...draft, status: 'sending', error: null },
      ...all.filter((other) => other.clientMsgId !== draft.clientMsgId),
    ]);
    const drop = () =>
      setPending((all) => all.filter((other) => other.clientMsgId !== draft.clientMsgId));
    try {
      const sent = await groupRoomCalls.send(id, draft);
      update((data) => withGroupMessage(data, sent));
      drop();
    } catch (thrown) {
      const error = toAppError(thrown);
      const why = errorText(t, error);
      if (
        error.reason === 'safety_filter' ||
        error.reason === 'entitlement' ||
        error.reason === 'group_role_required' ||
        error.reason === 'group_paused' ||
        error.reason === 'restricted'
      ) {
        // Refused for what it says, the plan, the role, the group or a restriction: the text goes
        // back and is never sent by itself; the group is read again for what changed.
        drop();
        setText(draft.body);
        setComposerError(error.reason === 'entitlement' ? t('groups.room.upsell') : why);
        if (error.reason !== 'safety_filter') {
          void detail.refetch();
          void queryClient.invalidateQueries({ queryKey: ENTITLEMENTS_KEY });
        }
      } else {
        // P-1013 (TRX-789) M7: why, by `send_failure_t`, as D9 does (ES6): a 429 is `rate_limited`
        // with Try again off until `retryAt`. A 404 (the group gone, or groups off) reads the group
        // again, which then shows it as not available, with no Try again.
        const failure = sendFailureOf(error);
        if (groupUnavailable(error.reason)) void detail.refetch();
        setPending((all) =>
          all.map((other) =>
            other.clientMsgId === draft.clientMsgId
              ? {
                  ...other,
                  status: 'failed',
                  error: why,
                  failure,
                  retryAt:
                    failure === 'rate_limited'
                      ? // The answer's Retry-After (P-1012).
                        (waitEndsAt(error, Date.now()) ?? Date.now())
                      : null,
                }
              : other,
          ),
        );
      }
    }
  };

  const send = () => {
    const body = text.trim();
    if (!body || length(text) > textMax) return;
    setText('');
    setComposerError(null);
    const reply = replyTo?.id ?? null;
    setReplyTo(null);
    void deliver({ clientMsgId: uuidv7(), body, replyTo: reply, status: 'sending', error: null });
  };

  const act = async (work: () => Promise<void>) => {
    setActionFailed(null);
    try {
      await work();
    } catch (thrown) {
      setActionFailed(errorText(t, toAppError(thrown)));
    }
  };
  const react = (target: GroupMessage, emoji: string) => {
    setActionsFor(null);
    const current = target.reactions.find((reaction) => reaction.mine);
    void act(async () => {
      if (current?.emoji === emoji) {
        await groupRoomCalls.unreact(id, target.id);
        update((data) => withoutMyReaction(data, target.id));
      } else {
        const made = await groupRoomCalls.react(id, target.id, emoji);
        update((data) => withGroupReactions(data, made.message_id, made.reactions));
      }
    });
  };
  const remove = (target: GroupMessage) => {
    setActionsFor(null);
    Alert.alert(t('chat.deleteTitle'), t('chat.deleteBody'), [
      { text: t('chat.cancel'), style: 'cancel' },
      {
        text: t('chat.delete'),
        style: 'destructive',
        onPress: () =>
          void act(async () => {
            await groupRoomCalls.remove(id, target.id);
            update((data) => withGroupDeleted(data, target.id, new Date().toISOString()));
          }),
      },
    ]);
  };

  const join = async () => {
    if (!group || joining) return;
    setJoining(true);
    setJoinError(null);
    try {
      const membership = await groupRoomCalls.join(id);
      setMembership(membership);
      void refreshLists();
    } catch (thrown) {
      const error = toAppError(thrown);
      setJoinError(
        error.reason === 'entitlement' ? t('groups.room.joinUpsell') : errorText(t, error),
      );
    } finally {
      setJoining(false);
    }
  };

  const name = group?.name ?? t('groups.title');
  const header = (
    <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
      <Button
        label={t('chat.back')}
        variant="ghost"
        testID="group.back"
        onPress={() => router.back()}
      />
      <View className="flex-1">
        <Text variant="title" numberOfLines={1} accessibilityRole="header">
          {name}
        </Text>
        {group ? (
          <Text variant="caption" muted numberOfLines={1} testID="group.subtitle">
            {`${t(`groups.topic.${group.topic}`)} · ${fillMessage(t('groups.memberCount'), {
              count: group.member_count,
            })}`}
          </Text>
        ) : null}
      </View>
      {group ? (
        <Button
          label={t('groups.room.about')}
          accessibilityLabel={fillMessage(t('groups.room.aboutFor'), { name })}
          variant="ghost"
          testID="group.about"
          onPress={() => router.push(`/group/${id}/about`)}
        />
      ) : null}
    </View>
  );
  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D13">
      <Stack.Screen options={{ headerShown: false }} />
      {header}
      {body}
    </SafeAreaView>
  );

  if (detail.isPending) {
    return frame(
      <View className="gap-3 p-4" testID="group.loading">
        <Skeleton className="h-10 w-2/3 rounded" />
        <Skeleton className="h-10 w-1/2 self-end rounded" />
      </View>,
    );
  }
  // P-1013 (TRX-789) M6: `feature_disabled` (groups off, 404) reads like `not_found`, with no Retry
  // that cannot succeed; a group that goes while open (a later read refused) shows the same.
  const gone = detail.error !== null && groupUnavailable(toAppError(detail.error).reason);
  if (!group || gone) {
    const unavailable = gone || !detail.error;
    return frame(
      <View className="gap-3 p-4">
        <ErrorText testID="group.error">
          {unavailable ? t('groups.room.unavailable') : errorText(t, toAppError(detail.error))}
        </ErrorText>
        {unavailable ? null : (
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="group.retry"
            onPress={() => void detail.refetch()}
          />
        )}
      </View>,
    );
  }

  if (!member) {
    // Not an active member: the group, its rules and how to join; never its messages.
    const waiting = my?.status === 'pending_approval';
    return frame(
      <ScrollView contentContainerClassName="gap-4 p-4" testID="group.outside">
        {group.description ? <Text>{group.description}</Text> : null}
        {group.rules.length > 0 ? (
          <View className="gap-1" testID="group.rules">
            <Text variant="label" muted>
              {t('groups.room.rules')}
            </Text>
            {group.rules.map((rule) => (
              <Text key={rule.position}>{`${rule.position}. ${rule.text}`}</Text>
            ))}
          </View>
        ) : null}
        <Text muted testID="group.membersOnly">
          {t('groups.room.membersOnly')}
        </Text>
        {waiting ? (
          <Text testID="group.pending">{t('groups.pending')}</Text>
        ) : group.join_rule === 'invite' ? (
          <Text muted testID="group.inviteOnly">
            {t('groups.room.inviteOnly')}
          </Text>
        ) : (
          <Button
            label={t(group.join_rule === 'ask' ? 'groups.room.ask' : 'groups.room.join')}
            testID="group.join"
            disabled={joining || online === false}
            onPress={() => void join()}
          />
        )}
        {joinError ? <ErrorText testID="group.joinError">{joinError}</ErrorText> : null}
      </ScrollView>,
    );
  }

  if (messages.isPending) {
    return frame(
      <View className="gap-3 p-4" testID="group.loading">
        <Skeleton className="h-10 w-2/3 rounded" />
        <Skeleton className="h-10 w-1/2 self-end rounded" />
      </View>,
    );
  }
  if (messages.error && items.length === 0) {
    return frame(
      <View className="gap-3 p-4">
        <ErrorText testID="group.error">{errorText(t, toAppError(messages.error))}</ErrorText>
        <Button
          label={t('common.retry')}
          variant="secondary"
          testID="group.retry"
          onPress={() => void messages.refetch()}
        />
      </View>,
    );
  }

  const block = postBlock(group, entitlements.data?.entitlements);
  const canModerate = my?.role === 'owner' || my?.role === 'admin';
  const canReact = reactionSet !== null && group.status === 'active';
  const byId = new Map(items.map((item) => [item.id, item]));
  const quoteOf = (replyId: string | null) => {
    if (!replyId) return null;
    const quoted = byId.get(replyId);
    return quoted ? groupMessageText(t, quoted) : t('chat.earlierMessage');
  };
  const senderOf = (item: GroupMessage) =>
    item.sender_id === me ? t('chat.you') : (item.sender_nickname ?? t('chats.hiddenMember'));
  const rows: Row[] = [
    ...pending.map((draft) => ({ pending: draft })),
    ...items.map((item) => ({ item })),
  ];
  const tooLong = length(text) > textMax;
  const strip = (pinned.data ?? []).filter((item) => !item.deleted_at);

  const composer = () => {
    if (block === 'entitlements_unknown') {
      // P-1013 (TRX-789) M8: what the member may do is not known yet: loading, then the error with
      // Retry; never the Premium upsell.
      return entitlements.isPending ? (
        <View className="p-4" testID="group.entitlementsLoading">
          <Skeleton className="h-10 w-full rounded" />
        </View>
      ) : (
        <View className="gap-2 p-4">
          <ErrorText testID="group.entitlementsError">
            {errorText(t, toAppError(entitlements.error))}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="group.entitlementsRetry"
            onPress={() => void entitlements.refetch()}
          />
        </View>
      );
    }
    if (block !== null && block !== 'not_member') {
      return (
        <Text muted className="p-4 text-center" testID="group.cannotPost">
          {composerError ?? t(POST_BLOCK_KEYS[block])}
        </Text>
      );
    }
    return (
      <View className="gap-2 border-t border-border p-3">
        {replyTo ? (
          <View className="flex-row items-center gap-2" testID="group.replying">
            <Text variant="caption" muted className="flex-1" numberOfLines={1}>
              {fillMessage(t('chat.replyingTo'), { text: groupMessageText(t, replyTo) })}
            </Text>
            <Button
              label={t('chat.cancel')}
              variant="ghost"
              testID="group.replyCancel"
              onPress={() => setReplyTo(null)}
            />
          </View>
        ) : null}
        {online === false ? (
          <Text variant="caption" muted testID="group.offline">
            {t('chat.offline')}
          </Text>
        ) : null}
        <TextField
          label={t('chat.message')}
          value={text}
          onChangeText={(next) => {
            setText(next);
            setComposerError(null);
          }}
          multiline
          testID="d13-msg"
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
        <Button
          label={t('chat.send')}
          testID="group.send"
          disabled={!text.trim() || tooLong || online === false}
          onPress={send}
        />
      </View>
    );
  };

  return frame(
    <KeyboardSafe>
      {strip.length > 0 ? (
        <View className="gap-1 border-b border-border px-4 py-2" testID="group.pinned">
          <Text variant="label" muted>
            {t('groups.room.pinned')}
          </Text>
          {strip.map((item) => (
            <Text key={item.id} numberOfLines={1} testID={`group.pinned.${item.id}`}>
              {`${item.sender_nickname ?? t('chats.hiddenMember')}: ${groupMessageText(t, item)}`}
            </Text>
          ))}
        </View>
      ) : null}
      <FlatList
        inverted
        className="flex-1"
        testID="group.list"
        data={rows}
        keyExtractor={(row) => ('pending' in row ? row.pending.clientMsgId : row.item.id)}
        ListEmptyComponent={
          <Text muted className="p-6 text-center" testID="group.empty">
            {t('groups.room.empty')}
          </Text>
        }
        ListFooterComponent={
          messages.hasNextPage ? (
            <View className="p-3">
              <Button
                label={t('chat.earlier')}
                variant="secondary"
                testID="group.earlier"
                disabled={messages.isFetchingNextPage || online === false}
                onPress={() => void messages.fetchNextPage()}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item: row }) =>
          'pending' in row ? (
            <PendingRow
              pending={row.pending}
              onRetry={(again) => void deliver(again)}
              // P-1184 (TRX-958): a message that failed can be deleted, as in D9 (ES6).
              onDelete={(gone) =>
                setPending((all) => all.filter((other) => other.clientMsgId !== gone.clientMsgId))
              }
            />
          ) : (
            <GroupMessageRow
              item={row.item}
              mine={me !== null && row.item.sender_id === me}
              senderName={senderOf(row.item)}
              time={rowTime(row.item.created_at, messages.dataUpdatedAt, locale)}
              quoted={quoteOf(row.item.reply_to_id)}
              onActions={openActions}
            />
          )
        }
      />
      {actionFailed ? (
        <View className="px-4">
          <ErrorText testID="group.actionFailed">{actionFailed}</ErrorText>
        </View>
      ) : null}
      {actionsFor ? (
        <View className="gap-2 border-t border-border p-3" testID="group.actionsMenu">
          {canReact ? (
            <View className="flex-row flex-wrap gap-2" accessibilityRole="menu">
              {reactionSet.map((emoji) => (
                <Pressable
                  key={emoji}
                  accessibilityRole="button"
                  accessibilityLabel={fillMessage(t('chat.reactWith'), { emoji })}
                  className="min-h-touch justify-center rounded-full bg-surface px-3 py-2"
                  testID={`group.react.${emoji}`}
                  onPress={() => react(actionsFor, emoji)}
                >
                  <Text>{emoji}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {block === null ? (
            <Button
              label={t('chat.reply')}
              variant="secondary"
              testID="group.reply"
              onPress={() => {
                setReplyTo(actionsFor);
                setActionsFor(null);
              }}
            />
          ) : null}
          {actionsFor.body ? (
            <Button
              label={t('chat.copy')}
              variant="secondary"
              testID="group.copy"
              onPress={() => {
                const body = actionsFor.body ?? '';
                setActionsFor(null);
                void Clipboard.setStringAsync(body);
              }}
            />
          ) : null}
          {actionsFor.sender_id === me || canModerate ? (
            <Button
              label={t('chat.delete')}
              variant="secondary"
              testID="group.delete"
              onPress={() => remove(actionsFor)}
            />
          ) : null}
          {actionsFor.sender_id !== null && actionsFor.sender_id !== me ? (
            <Button
              label={t('groups.room.report')}
              variant="secondary"
              testID="group.report"
              onPress={() => {
                const target = actionsFor;
                setActionsFor(null);
                handOffSheet(target.sender_id ?? '', { name: target.sender_nickname ?? '' });
                router.push({
                  pathname: '/report/[userId]',
                  params: {
                    userId: target.sender_id ?? '',
                    context: 'chat_actions',
                    subjectType: 'group_message',
                    subjectId: target.id,
                  },
                });
              }}
            />
          ) : null}
          {actionsFor.sender_id !== null && actionsFor.sender_id !== me ? (
            <Button
              label={fillMessage(t('chat.block'), { name: senderOf(actionsFor) })}
              variant="secondary"
              testID="group.block"
              onPress={() => {
                const target = actionsFor;
                setActionsFor(null);
                handOffSheet(target.sender_id ?? '', { name: target.sender_nickname ?? '' });
                router.push({
                  pathname: '/block/[userId]',
                  params: { userId: target.sender_id ?? '', surface: 'group' },
                });
              }}
            />
          ) : null}
          <Button
            label={t('chat.cancel')}
            variant="ghost"
            testID="group.actionsClose"
            onPress={() => setActionsFor(null)}
          />
        </View>
      ) : null}
      {composer()}
    </KeyboardSafe>,
  );
}
