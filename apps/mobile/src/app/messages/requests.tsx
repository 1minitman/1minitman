import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { Stack, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { RequestCard, useAnswerRequest } from '@/components/requests/request-card';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { messageOr, useTranslate } from '@/lib/i18n';
import { useRefetchOnFocus } from '@/lib/intros';
import { useIsOnline } from '@/lib/network';
import { realtime } from '@/lib/realtime/realtime';
import { REQUESTS_KEY, REQUEST_EVENTS, type RequestList } from '@/lib/requests';
import { useRequestsList } from '@/lib/use-requests';

const TABS: readonly {
  list: RequestList;
  key: 'requests.tab.pending' | 'requests.tab.filtered';
}[] = [
  { list: 'pending', key: 'requests.tab.pending' },
  { list: 'filtered', key: 'requests.tab.filtered' },
];

/**
 * H7 Message requests (MOD-08-MOB-06, P-0815): the Direct Specs sent to the member, with the
 * Filtered list where likely spam lands (P-0782) as a second tab. Each row has the sender, the note,
 * the days left before it expires, and Accept and Decline named for the sender; the row opens H8.
 * Kept current by `request.new` and `request.updated`, on focus, and by polling while the socket
 * is down (P-0810). A group member's request (GAP-MOD08-11) shows the same way.
 */
export default function RequestsScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const [list, setList] = useState<RequestList>('pending');
  const answer = useAnswerRequest();

  const page = useRequestsList(list);
  useRefetchOnFocus(page.refetch);
  useEffect(() => {
    const bus = realtime().bus;
    const offs = REQUEST_EVENTS.map((type) =>
      bus.on(type, () => void queryClient.invalidateQueries({ queryKey: REQUESTS_KEY })),
    );
    return () => offs.forEach((off) => off());
  }, [queryClient]);

  const items = (page.data?.pages ?? []).flatMap((one) => one.items);
  const body = () => {
    if (page.isPending) {
      return (
        <View className="gap-3" testID="requests.loading">
          <Skeleton className="h-20 w-full rounded" />
          <Skeleton className="h-20 w-full rounded" />
        </View>
      );
    }
    if (page.error && items.length === 0) {
      return (
        <View className="gap-3">
          <ErrorText testID="requests.error">
            {messageOr(t, messageKeyFor(toAppError(page.error)), 'error.internal')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="requests.retry"
            onPress={() => void page.refetch()}
          />
        </View>
      );
    }
    if (items.length === 0) {
      return (
        <Text muted testID={`requests.empty.${list}`}>
          {t(list === 'pending' ? 'requests.empty.pending' : 'requests.empty.filtered')}
        </Text>
      );
    }
    return (
      <View testID={`requests.list.${list}`}>
        {list === 'filtered' ? (
          <Text variant="caption" muted className="pb-2" testID="requests.filteredNote">
            {t('requests.filteredNote')}
          </Text>
        ) : null}
        {items.map((request) => (
          <RequestCard
            key={request.id}
            request={request}
            now={page.dataUpdatedAt}
            answer={answer}
            onOpen={() => router.push(`/messages/${request.conversation_id}`)}
          />
        ))}
        {page.hasNextPage ? (
          <View className="mt-3">
            <Button
              label={t('chats.more')}
              variant="secondary"
              testID="requests.more"
              disabled={page.isFetchingNextPage || online === false}
              onPress={() => void page.fetchNextPage()}
            />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H7">
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
        <Button
          label={t('chat.back')}
          variant="ghost"
          testID="requests.back"
          onPress={() => router.back()}
        />
        <Text variant="title" className="flex-1" accessibilityRole="header">
          {t('requests.title')}
        </Text>
      </View>
      <View className="flex-row gap-2 px-4 pt-3" accessibilityRole="tablist">
        {TABS.map((tab) => (
          <Pressable
            key={tab.list}
            accessibilityRole="tab"
            accessibilityState={{ selected: list === tab.list }}
            className={`min-h-12 flex-1 items-center justify-center rounded-sm ${
              list === tab.list ? 'bg-inverse-bg' : 'border border-border'
            }`}
            onPress={() => setList(tab.list)}
            testID={`requests.tab.${tab.list}`}
          >
            <Text className={list === tab.list ? 'text-inverse-fg' : undefined}>{t(tab.key)}</Text>
          </Pressable>
        ))}
      </View>
      <ScrollView contentContainerClassName="px-4 pb-8 pt-3">{body()}</ScrollView>
    </SafeAreaView>
  );
}
