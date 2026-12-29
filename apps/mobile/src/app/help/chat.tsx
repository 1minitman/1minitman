import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { rowTime } from '@/lib/chats';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRefetchOnFocus } from '@/lib/intros';
import { useIsOnline } from '@/lib/network';
import { outbox, useOutboxStore, type OutboxItem } from '@/lib/outbox';
import { realtime, useRealtimePoll } from '@/lib/realtime/realtime';
import {
  SUPPORT_MESSAGE_MAX,
  SUPPORT_TICKETS_KEY,
  chatTicket,
  queueSupportMessage,
  queuedSupportMessages,
  supportCalls,
  supportMessagesKey,
  useSupportOutboxStore,
  type RefusedMessage,
  type SupportMessage,
} from '@/lib/support';
import { usePreferencesStore } from '@/stores/preferences';
import { KeyboardSafe } from '@/components/keyboard-safe';

const length = (text: string) => Array.from(text.trim()).length;
/** A help article's id from H1A's route (P-1193); anything else is ignored. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row =
  { queued: OutboxItem } | { refused: RefusedMessage } | { message: SupportMessage; last: boolean };

/**
 * H1B Chat with support (MOD-14-MOB-03, P-0878; plan §3.2, §7). The member's in-app chat ticket:
 * the newest one not closed (a solved one says so; writing reopens it), or `?ticket=` (N30's
 * deep link, once MOD-11 routes it). Messages read newest at the bottom with earlier ones on
 * request; each reads as one item with who wrote it (You, the agent's support-facing name, or
 * Support) and the time; the member's words are shown as text, never linked. The message box
 * `h1b-msg` (1–4,000) sends through the outbox: offline it waits and goes once, with its id as
 * the `client_id`; the first message opens the ticket. Sent shows "we'll notify you"; one the
 * server refused shows why, with Retry and Delete (and the `error` haptic). An agent's reply
 * (`support.message.new`) reads the messages again, as do focus and, while the socket is down, a
 * poll; opening and each reply while open mark the agent's replies read. Not here: quick-topic
 * chips (GAP-MOD14-01, -20), the rating after "solved" (GAP-MOD14-03) and attachments
 * (GAP-MOD14-07). Copy: GAP-MOD14-60.
 */
export default function SupportChat() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline();
  const poll = useRealtimePoll();
  const failed = useHaptic('error');
  const params = useLocalSearchParams<{ ticket?: string; article?: string }>();
  // P-1193: opened from H1A's "No → Chat with us": a new ticket names the article.
  const article =
    typeof params.article === 'string' && UUID.test(params.article) ? params.article : null;

  const tickets = useQuery({
    queryKey: SUPPORT_TICKETS_KEY,
    queryFn: supportCalls.tickets,
    refetchInterval: poll,
  });
  const ticket =
    (typeof params.ticket === 'string'
      ? tickets.data?.find((item) => item.id === params.ticket && item.status !== 'closed')
      : undefined) ?? chatTicket(tickets.data);
  const ticketId = ticket?.id ?? null;
  const messages = useInfiniteQuery({
    queryKey: supportMessagesKey(ticketId ?? ''),
    queryFn: ({ pageParam }) => supportCalls.messages(ticketId ?? '', pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: ticketId !== null,
    refetchInterval: poll,
  });
  useRefetchOnFocus(tickets.refetch);

  // What waits in the outbox, read again whenever it changes or a run ends.
  const pendingCount = useOutboxStore((state) => state.pending);
  const [runs, setRuns] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- read again when the outbox changes
  const queued = useMemo(() => queuedSupportMessages(), [pendingCount, runs]);
  useEffect(
    () =>
      outbox.onRun((result) => {
        setRuns((n) => n + 1);
        if (result.sent > 0) void queryClient.invalidateQueries({ queryKey: ['support'] });
      }),
    [queryClient],
  );
  const refused = useSupportOutboxStore((state) => state.refused);
  const seenRefused = useRef(refused.length);
  useEffect(() => {
    if (refused.length > seenRefused.current) failed();
    seenRefused.current = refused.length;
  }, [refused.length, failed]);

  // An agent replied: the messages and the ticket are read again (the event carries no text).
  useEffect(
    () =>
      realtime().bus.on('support.message.new', (raw) => {
        const ticketOf = (raw as { ticket_id?: unknown } | null)?.ticket_id;
        if (ticketId === null || ticketOf === ticketId) {
          void queryClient.invalidateQueries({ queryKey: ['support'] });
        }
      }),
    [ticketId, queryClient],
  );

  // The agent's replies are marked read once each, while they are unread.
  const marked = useRef<string | null>(null);
  const items = (messages.data?.pages ?? []).flatMap((page) => page.items);
  const newestAgent = items.find((item) => item.author_kind === 'agent') ?? null;
  useEffect(() => {
    if (!ticket || ticket.unread === 0 || !newestAgent) return;
    const mark = `${ticket.id}:${newestAgent.id}`;
    if (marked.current === mark) return;
    marked.current = mark;
    supportCalls
      .read(ticket.id)
      .then(() => queryClient.invalidateQueries({ queryKey: SUPPORT_TICKETS_KEY }))
      .catch(() => {
        marked.current = null;
      });
  }, [ticket, newestAgent, queryClient]);

  const [text, setText] = useState('');
  const tooLong = length(text) > SUPPORT_MESSAGE_MAX;
  const send = (body: string) => {
    // Past the limit Send is off, and a refused message was within it when first sent.
    if (!body.trim()) return false;
    if (queueSupportMessage(ticketId, body, undefined, article) === null) return false;
    setRuns((n) => n + 1);
    return true;
  };
  const dropRefused = (id: string) =>
    useSupportOutboxStore.setState((state) => ({
      refused: state.refused.filter((item) => item.id !== id),
    }));

  const back = () => router.back();
  if (tickets.isPending) {
    return (
      <SafeAreaView className="flex-1 bg-bg" testID="screen.H1B">
        <View className="px-4">
          <AuthHeader title={t('help.chat.title')} onBack={back} />
        </View>
        <View className="gap-3 p-4" testID="h1b.loading">
          <Skeleton className="h-10 w-2/3 rounded" />
          <Skeleton className="h-10 w-1/2 self-end rounded" />
        </View>
      </SafeAreaView>
    );
  }
  const loadError = tickets.error ?? (messages.error && items.length === 0 ? messages.error : null);

  const newestMember = items.find((item) => item.author_kind === 'member') ?? null;
  const rows: Row[] = [
    ...refused.map((item) => ({ refused: item })),
    ...[...queued].reverse().map((item) => ({ queued: item })),
    ...items.map((message) => ({
      message,
      last: message.id === newestMember?.id && items[0]?.id === message.id,
    })),
  ];

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H1B">
      <View className="px-4">
        <AuthHeader title={t('help.chat.title')} onBack={back} />
      </View>
      <KeyboardSafe>
        {ticket?.status === 'solved' ? (
          <Text muted className="px-4 py-2" testID="h1b.solved">
            {t('help.chat.solved')}
          </Text>
        ) : null}
        {loadError ? (
          <View className="gap-2 px-4 py-2">
            <ErrorText testID="h1b.error">{errorText(t, toAppError(loadError))}</ErrorText>
            <Button
              label={t('common.retry')}
              variant="secondary"
              testID="h1b.retry"
              onPress={() => void queryClient.invalidateQueries({ queryKey: ['support'] })}
            />
          </View>
        ) : null}
        <FlatList
          inverted
          className="flex-1"
          testID="h1b.list"
          data={rows}
          keyExtractor={(row) =>
            'queued' in row
              ? `q-${row.queued.id}`
              : 'refused' in row
                ? `r-${row.refused.id}`
                : row.message.id
          }
          ListEmptyComponent={
            loadError ? undefined : (
              <Text muted className="p-6 text-center" testID="h1b.empty">
                {t('help.chat.empty')}
              </Text>
            )
          }
          ListFooterComponent={
            messages.hasNextPage ? (
              <View className="p-3">
                <Button
                  label={t('chat.earlier')}
                  variant="secondary"
                  testID="h1b.earlier"
                  disabled={messages.isFetchingNextPage || online === false}
                  onPress={() => void messages.fetchNextPage()}
                />
              </View>
            ) : undefined
          }
          renderItem={({ item: row }) => {
            if ('queued' in row) {
              return (
                <Bubble
                  mine
                  body={String(row.queued.payload.body ?? '')}
                  label={t('help.chat.you')}
                  status={t(online === false ? 'help.chat.waiting' : 'help.chat.sending')}
                  testID={`h1b.queued.${row.queued.id}`}
                />
              );
            }
            if ('refused' in row) {
              const why = row.refused.error
                ? errorText(t, row.refused.error)
                : t('help.chat.failed');
              return (
                <View className="items-end px-4 py-1" testID={`h1b.refused.${row.refused.id}`}>
                  <Bubble mine body={row.refused.body} label={t('help.chat.you')} status={why} />
                  <View className="flex-row gap-2">
                    <Button
                      label={t('common.retry')}
                      variant="ghost"
                      testID={`h1b.resend.${row.refused.id}`}
                      disabled={online === false}
                      onPress={() => {
                        if (send(row.refused.body)) dropRefused(row.refused.id);
                      }}
                    />
                    <Button
                      label={t('help.chat.delete')}
                      variant="ghost"
                      testID={`h1b.delete.${row.refused.id}`}
                      onPress={() => dropRefused(row.refused.id)}
                    />
                  </View>
                </View>
              );
            }
            const { message } = row;
            const mine = message.author_kind === 'member';
            const who = mine
              ? t('help.chat.you')
              : message.author_kind === 'agent'
                ? (message.agent_display_name ?? t('help.chat.support'))
                : t('help.chat.support');
            return (
              <Bubble
                mine={mine}
                body={message.body}
                label={who}
                time={rowTime(message.created_at, messages.dataUpdatedAt, locale)}
                status={row.last ? t('help.chat.sent') : null}
                testID={`h1b.msg.${message.id}`}
              />
            );
          }}
        />
        <View className="gap-2 border-t border-border p-3">
          {online === false ? (
            <Text variant="caption" muted testID="h1b.offline">
              {t('help.chat.offline')}
            </Text>
          ) : null}
          <TextField
            label={t('help.chat.message')}
            value={text}
            onChangeText={setText}
            multiline
            testID="h1b-msg"
            hint={
              length(text) > SUPPORT_MESSAGE_MAX * 0.9
                ? fillMessage(t('intro.count'), { count: length(text), max: SUPPORT_MESSAGE_MAX })
                : null
            }
            error={
              tooLong
                ? fillMessage(t('error.field.too_long'), {
                    label: t('help.chat.message'),
                    max: SUPPORT_MESSAGE_MAX,
                  })
                : null
            }
          />
          <Button
            label={t('chat.send')}
            testID="h1b.send"
            disabled={!text.trim() || tooLong}
            onPress={() => {
              if (send(text)) setText('');
            }}
          />
        </View>
      </KeyboardSafe>
    </SafeAreaView>
  );
}

/** One message: who wrote it, the text (never linked), the time and its state. */
const Bubble = ({
  mine,
  body,
  label,
  time,
  status,
  testID,
}: {
  mine: boolean;
  body: string;
  label: string;
  time?: string;
  status?: string | null;
  testID?: string;
}) => (
  <View className={`px-4 py-1 ${mine ? 'items-end' : 'items-start'}`} testID={testID}>
    <View
      className={`max-w-[85%] rounded-lg px-3 py-2 ${mine ? 'bg-inverse-bg' : 'bg-surface'}`}
      accessible
      accessibilityLabel={[label, time, body, status].filter(Boolean).join(', ')}
    >
      {mine ? null : (
        <Text variant="caption" muted>
          {label}
        </Text>
      )}
      <Text className={mine ? 'text-inverse-fg' : undefined}>{body}</Text>
    </View>
    {time || status ? (
      <Text
        variant="caption"
        muted
        className="mt-0.5"
        accessibilityLiveRegion={status ? 'polite' : undefined}
      >
        {[time, status].filter(Boolean).join(' · ')}
      </Text>
    ) : null}
  </View>
);
