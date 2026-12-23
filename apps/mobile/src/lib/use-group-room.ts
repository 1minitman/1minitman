import {
  GroupMessageDeletedDataSchema,
  GroupMessageNewDataSchema,
  GroupMessageReactionDataSchema,
  GroupUpdatedDataSchema,
} from '@1minitman/contracts';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  groupKey,
  groupMessages,
  groupMessagesKey,
  groupPinnedKey,
  groupRoomCalls,
  isActiveMember,
  withGroupDeleted,
  withGroupMessage,
  withGroupReactions,
  type GroupMessagesData,
} from './group-room';
import { GROUPS_KEY, groupsKey } from './groups';
import { useRefetchOnFocus } from './intros';
import { realtime, useRealtimePoll } from './realtime/realtime';

/**
 * One group's room (D13, P-0868): the group and, for an active member, its messages and pinned
 * strip, kept current by this group's socket events (a new message, a delete, a reaction summary;
 * `group.updated` reads the group again, as a membership or status change), read again on focus and
 * polled while the socket is down (P-0810). Messages are not asked for until the member is active.
 */
export const useGroupRoom = (groupId: string) => {
  const queryClient = useQueryClient();
  const poll = useRealtimePoll();

  const detail = useQuery({
    queryKey: groupKey(groupId),
    queryFn: () => groupRoomCalls.detail(groupId),
    refetchInterval: poll,
  });
  const member = isActiveMember(detail.data);
  const messages = useInfiniteQuery({
    queryKey: groupMessagesKey(groupId),
    queryFn: ({ pageParam }) => groupRoomCalls.messages(groupId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
    enabled: member,
    refetchInterval: poll,
  });
  const pinned = useQuery({
    queryKey: groupPinnedKey(groupId),
    queryFn: () => groupRoomCalls.pinned(groupId),
    enabled: member,
    refetchInterval: poll,
  });
  useRefetchOnFocus(detail.refetch);

  useEffect(() => {
    const bus = realtime().bus;
    const update = (
      change: (data: GroupMessagesData | undefined) => GroupMessagesData | undefined,
    ) => queryClient.setQueryData<GroupMessagesData>(groupMessagesKey(groupId), change);
    const offs = [
      bus.on('group.message.new', (raw) => {
        const parsed = GroupMessageNewDataSchema.safeParse(raw);
        if (!parsed.success || parsed.data.message.group_id !== groupId) return;
        update((data) => withGroupMessage(data, parsed.data.message));
        if (parsed.data.message.is_pinned) {
          void queryClient.invalidateQueries({ queryKey: groupPinnedKey(groupId) });
        }
      }),
      bus.on('group.message.deleted', (raw) => {
        const parsed = GroupMessageDeletedDataSchema.safeParse(raw);
        if (!parsed.success || parsed.data.group_id !== groupId) return;
        update((data) => withGroupDeleted(data, parsed.data.message_id, parsed.data.deleted_at));
        void queryClient.invalidateQueries({ queryKey: groupPinnedKey(groupId) });
      }),
      bus.on('group.message.reaction', (raw) => {
        const parsed = GroupMessageReactionDataSchema.safeParse(raw);
        if (!parsed.success || parsed.data.group_id !== groupId) return;
        update((data) => withGroupReactions(data, parsed.data.message_id, parsed.data.reactions));
      }),
      bus.on('group.updated', (raw) => {
        const parsed = GroupUpdatedDataSchema.safeParse(raw);
        if (!parsed.success || parsed.data.group_id !== groupId) return;
        void queryClient.invalidateQueries({ queryKey: groupKey(groupId), exact: true });
        void queryClient.invalidateQueries({ queryKey: groupsKey({ mine: true }) });
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [groupId, queryClient]);

  return {
    detail,
    messages,
    pinned,
    items: groupMessages(messages.data),
    member,
    /** The lists D12 shows (membership and unread counts), read again after a change here. */
    refreshLists: () =>
      queryClient.invalidateQueries({
        queryKey: GROUPS_KEY,
        predicate: (query) => query.queryKey[1] !== 'room',
      }),
  };
};
