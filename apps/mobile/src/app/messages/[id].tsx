import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { RequestCard, useAnswerRequest } from '@/components/requests/request-card';
import { CONVERSATIONS_KEY, chatsCalls } from '@/lib/chats';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { realtime } from '@/lib/realtime/realtime';
import { REQUEST_EVENTS, REQUESTS_KEY } from '@/lib/requests';
import { useRequestsList } from '@/lib/use-requests';
import { handOffSheet } from '@/lib/safety';
import { useLeaveIfBlocked } from '@/lib/use-leave-if-blocked';

/**
 * H8 one message request (MOD-08-MOB-06, P-0815), by its conversation. The member it was sent to
 * sees the sender, the note and the days left, with Accept, Decline, Block (H4) and Report (H3 from
 * `dm_thread`, P-0879); the member who
 * sent it sees only that it waits for a reply (no read status before acceptance, rule 12; never that
 * it was filtered, P-0782). Once accepted it is a chat: H8 hands over to D9 (coordinator, 22 Dec
 * 2026). There is no read of one request, so it comes from H7's lists and the sender's from the
 * Chats list.
 */
export default function RequestScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { id } = useLocalSearchParams<{ id: string }>();
  const answer = useAnswerRequest();
  const pending = useRequestsList('pending');
  const filtered = useRequestsList('filtered');
  const chats = useQuery({
    queryKey: CONVERSATIONS_KEY,
    queryFn: () => chatsCalls.conversations(),
  });

  const request =
    [...(pending.data?.pages ?? []), ...(filtered.data?.pages ?? [])]
      .flatMap((page) => page.items)
      .find((item) => item.conversation_id === id) ?? null;
  const row = chats.data?.items.find((item) => item.conversation_id === id) ?? null;
  useLeaveIfBlocked(request?.sender.user_id ?? row?.other_user_id);

  useEffect(() => {
    const bus = realtime().bus;
    const offs = REQUEST_EVENTS.map((type) =>
      bus.on(type, () => {
        void queryClient.invalidateQueries({ queryKey: REQUESTS_KEY });
        void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      }),
    );
    return () => offs.forEach((off) => off());
  }, [queryClient]);
  // Accepted (by either member): it is a chat now.
  useEffect(() => {
    if (!request && row?.state === 'open') router.replace(`/chat/${id}`);
  }, [request, row?.state, router, id]);

  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H8">
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
        <Button
          label={t('chat.back')}
          variant="ghost"
          testID="h8.back"
          onPress={() => router.back()}
        />
        <Text variant="title" className="flex-1" accessibilityRole="header" numberOfLines={1}>
          {request?.sender.nickname ?? row?.other_nickname ?? t('requests.title')}
        </Text>
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 py-4">{body}</ScrollView>
    </SafeAreaView>
  );

  if (request) {
    const name = request.sender.nickname;
    return frame(
      <>
        <RequestCard
          request={request}
          now={pending.dataUpdatedAt || filtered.dataUpdatedAt}
          answer={answer}
        />
        <Button
          label={fillMessage(t('chat.block'), { name })}
          variant="secondary"
          testID="h8.block"
          onPress={() => {
            handOffSheet(request.sender.user_id, { name });
            router.push({
              pathname: '/block/[userId]',
              params: { userId: request.sender.user_id, surface: 'dm_thread' },
            });
          }}
        />
        <Button
          label={fillMessage(t('chat.report'), { name })}
          variant="secondary"
          testID="h8.report"
          onPress={() => {
            handOffSheet(request.sender.user_id, { name });
            router.push({
              pathname: '/report/[userId]',
              params: { userId: request.sender.user_id, context: 'dm_thread' },
            });
          }}
        />
      </>,
    );
  }
  if (row?.state === 'request') {
    return frame(
      <Text testID="h8.waiting">
        {fillMessage(t('requests.waiting'), {
          name: row.other_nickname ?? t('chats.hiddenMember'),
        })}
      </Text>,
    );
  }
  if (pending.isPending || filtered.isPending || chats.isPending) {
    return frame(
      <View testID="h8.loading">
        <Skeleton className="h-24 w-full rounded" />
      </View>,
    );
  }
  return frame(
    <View className="gap-3">
      <Text muted testID="h8.unavailable">
        {t('requests.unavailable')}
      </Text>
      <Button
        label={t('intro.toChats')}
        variant="secondary"
        testID="h8.toChats"
        onPress={() => router.replace('/(tabs)/chats')}
      />
    </View>,
  );
}
