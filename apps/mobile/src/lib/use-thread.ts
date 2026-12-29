import {
  ConversationClosedDataSchema,
  MessageDeletedDataSchema,
  MessageNewDataSchema,
  MessageReactionDataSchema,
  ReadUpdatedDataSchema,
  TypingDataSchema,
} from '@1minitman/contracts';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { CONVERSATIONS_KEY } from './chats';
import { useRefetchOnFocus } from './intros';
import { realtime, useRealtimePoll } from './realtime/realtime';
import {
  threadCalls,
  threadKey,
  threadMessages,
  withDeleted,
  withMessage,
  withReaction,
  withWatermark,
  type ThreadData,
} from './thread';
import { forgetMember } from './forget-member';

/** How long the other member's typing line stays without a new `typing` frame (the server's 6 s). */
export const TYPING_SHOWN_MS = 6_000;

/**
 * One conversation's thread (D9, P-0813): the pages, kept current by this conversation's own socket
 * events (a new message, a delete, a reaction, the other member's read mark, the close), read again
 * on focus and on resume, and polled while the socket is down (P-0810). `closed` is the reason the
 * conversation closed while open here; `typing` is whether the other member is typing.
 */
export const useThread = (conversationId: string, me: string | null) => {
  const queryClient = useQueryClient();
  const poll = useRealtimePoll();
  const [closed, setClosed] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const key = threadKey(conversationId);

  const thread = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => threadCalls.page(conversationId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before,
    refetchInterval: poll,
  });
  useRefetchOnFocus(thread.refetch);

  useEffect(() => {
    const bus = realtime().bus;
    const update = (change: (data: ThreadData | undefined) => ThreadData | undefined) =>
      queryClient.setQueryData<ThreadData>(threadKey(conversationId), change);
    const mine = (data: { conversation_id: string }) => data.conversation_id === conversationId;
    let typingTimer: ReturnType<typeof setTimeout> | undefined;
    const offs = [
      bus.on('message.new', (raw) => {
        const parsed = MessageNewDataSchema.safeParse(raw);
        if (!parsed.success || !mine(parsed.data.message)) return;
        update((data) => withMessage(data, parsed.data.message));
        if (parsed.data.message.sender_id !== me) setTyping(false);
      }),
      bus.on('message.deleted', (raw) => {
        const parsed = MessageDeletedDataSchema.safeParse(raw);
        if (!parsed.success || !mine(parsed.data)) return;
        update((data) => withDeleted(data, parsed.data.message_id, parsed.data.deleted_at));
      }),
      bus.on('message.reaction', (raw) => {
        const parsed = MessageReactionDataSchema.safeParse(raw);
        if (!parsed.success || !mine(parsed.data)) return;
        update((data) => withReaction(data, { ...parsed.data, at: new Date().toISOString() }));
      }),
      bus.on('read.updated', (raw) => {
        const parsed = ReadUpdatedDataSchema.safeParse(raw);
        if (!parsed.success || !mine(parsed.data) || parsed.data.user_id === me) return;
        const { user_id, last_read_message_id, last_read_at } = parsed.data;
        update((data) => withWatermark(data, { user_id, last_read_message_id, last_read_at }));
      }),
      bus.on('conversation.closed', (raw) => {
        const parsed = ConversationClosedDataSchema.safeParse(raw);
        if (!parsed.success || !mine(parsed.data)) return;
        setClosed(parsed.data.reason);
        // The chat is removed (MOD-09 rule 9, P-1044): its messages and media leave the cache,
        // whatever closed it; the screen shows only that it ended.
        forgetMember(queryClient, [parsed.data.conversation_id]);
        void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      }),
      bus.on('typing', (raw) => {
        const parsed = TypingDataSchema.safeParse(raw);
        if (!parsed.success || !mine(parsed.data) || parsed.data.user_id === me) return;
        clearTimeout(typingTimer);
        setTyping(parsed.data.typing);
        if (parsed.data.typing) typingTimer = setTimeout(() => setTyping(false), TYPING_SHOWN_MS);
      }),
    ];
    return () => {
      clearTimeout(typingTimer);
      offs.forEach((off) => off());
    };
  }, [conversationId, me, queryClient]);

  const first = thread.data?.pages[0];
  return {
    thread,
    messages: threadMessages(thread.data),
    participant: first?.participant ?? null,
    /** The other member (P-0837); null only for a conversation with no other member row. */
    other: first?.other ?? null,
    /** The conversation's match (P-0837); null for a Direct Spec chat. */
    matchId: first?.match_id ?? null,
    watermark: first?.read_watermark ?? null,
    closed,
    typing,
  };
};
