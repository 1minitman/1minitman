import { CONVERSATION_SEARCH_MAX } from '@1minitman/contracts';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { memo, useEffect, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, View, type Text as NativeText } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import {
  CHAT_LIST_EVENTS,
  CONVERSATIONS_KEY,
  FRESH_MATCHES_KEY,
  chatsCalls,
  hoursLeft,
  rowTime,
  type ConversationRow,
  type FreshMatch,
} from '@/lib/chats';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useRefetchOnFocus } from '@/lib/intros';
import { badgeText, useUnread } from '@/lib/badges';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { REQUESTS_KEY } from '@/lib/requests';
import { useRequestsList } from '@/lib/use-requests';
import { realtime, useRealtimePoll } from '@/lib/realtime/realtime';
import { SEARCH_MIN, searchKey, threadCalls, type SearchHit } from '@/lib/thread';
import { usePreferencesStore } from '@/stores/preferences';
import { RemoteImage } from '@/components/remote-image';
import { useFocusOnMount } from '@/lib/a11y-focus';
import { avatar, avatarOf } from '@/lib/photo';
import { useLoadState } from '@/lib/load-state';

/**
 * D8 Chats with ES3 (MOD-08-MOB-01, P-0811). The fresh matches row (`GET /v1/matches`, with the
 * hours left on each intro; hidden for a plan without 1-minute intros) above the conversations
 * (`GET /v1/conversations`, newest message first, "Load more" while there is more). A row shows the
 * photo, name, last message, time, unread count, and whether it is muted or read-only. ES3: no
 * matches yet, or matches but no chats (under the fresh row). Offline keeps the last list read,
 * with its age; the ES5 banner says the rest. The socket refetches on its events and while it is
 * down the lists poll (P-0810). The Black Badge line shows without `chat.full`; its button waits
 * for D15. A row opens its thread (D9, P-0813). Search (P-0813) finds names and messages across
 * the member's conversations (`GET /v1/conversations/search`, from two characters, after a short
 * pause); a hit opens its thread at the newest message. "Message requests" (P-0815) opens H7 when
 * either list has a request (there is no count route, GAP-MOD00-06). Not yet:
 * presence (no event in the contract) and the groups row (MOD-12).
 */
/** Search waits for a pause in typing before asking the API. */
const SEARCH_PAUSE_MS = 300;

export default function ChatsScreen() {
  // P-1076: the screen's title takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline();
  const router = useRouter();
  const queryClient = useQueryClient();
  const poll = useRealtimePoll();
  const [more, setMore] = useState<{ items: ConversationRow[]; cursor: string | null } | null>(
    null,
  );
  const [moreFailed, setMoreFailed] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const searching = searched.length >= SEARCH_MIN;
  const search = useQuery({
    queryKey: searchKey(searched),
    queryFn: () => threadCalls.search(searched),
    enabled: searching,
  });

  const page = useQuery({
    queryKey: CONVERSATIONS_KEY,
    queryFn: () => chatsCalls.conversations(),
    refetchInterval: poll,
  });
  const fresh = useQuery({
    queryKey: FRESH_MATCHES_KEY,
    queryFn: chatsCalls.freshMatches,
    refetchInterval: poll,
  });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const pendingRequests = useRequestsList('pending');
  const filteredRequests = useRequestsList('filtered');
  // H7's waiting Direct Specs, counted as the tab badge counts them (P-0945).
  const requestsWaiting = badgeText(useUnread()?.requests);
  const hasRequests = [pendingRequests, filteredRequests].some(
    (list) => (list.data?.pages[0]?.items.length ?? 0) > 0,
  );
  // Back on the tab, the fresh row is read again; resume is the query client's (GAP-MOD08-59).
  useRefetchOnFocus(fresh.refetch);

  // The socket's events read the lists again; a fresh first page drops the pages loaded after it.
  useEffect(() => {
    const bus = realtime().bus;
    const offs = [
      ...CHAT_LIST_EVENTS.conversations.map((type) =>
        bus.on(type, () => {
          setMore(null);
          void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
        }),
      ),
      ...CHAT_LIST_EVENTS.matches.map((type) =>
        bus.on(type, () => void queryClient.invalidateQueries({ queryKey: FRESH_MATCHES_KEY })),
      ),
      ...['request.new', 'request.updated'].map((type) =>
        bus.on(type, () => void queryClient.invalidateQueries({ queryKey: REQUESTS_KEY })),
      ),
    ];
    return () => offs.forEach((off) => off());
  }, [queryClient]);

  const rows = [...(page.data?.items ?? []), ...(more?.items ?? [])];
  const cursor = more ? more.cursor : (page.data?.next_cursor ?? null);
  const matches = fresh.data?.items ?? [];
  // The list's own clock: when it was read. Times and hours left are as of then.
  const readAt = page.dataUpdatedAt;

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreFailed(null);
    try {
      const next = await chatsCalls.conversations(cursor);
      setMore({ items: [...(more?.items ?? []), ...next.items], cursor: next.next_cursor });
    } catch (thrown) {
      setMoreFailed(errorText(t, toAppError(thrown)));
    } finally {
      setLoadingMore(false);
    }
  };

  const results = () => {
    if (search.isPending) {
      return (
        <View testID="chats.search.loading">
          <Skeleton className="h-16 w-full rounded" />
        </View>
      );
    }
    if (search.error) {
      return (
        <ErrorText testID="chats.search.error">{errorText(t, toAppError(search.error))}</ErrorText>
      );
    }
    const hits = search.data?.items ?? [];
    if (hits.length === 0) {
      return (
        <Text muted testID="chats.search.none">
          {fillMessage(t('chats.search.none'), { query: searched })}
        </Text>
      );
    }
    return (
      <View testID="chats.search.results">
        {hits.map((hit) => (
          <SearchRow
            key={`${hit.conversation_id}.${hit.message_id ?? 'name'}`}
            hit={hit}
            now={search.dataUpdatedAt}
            locale={locale}
          />
        ))}
      </View>
    );
  };

  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const pageLoad = useLoadState(page);
  const conversations = () => {
    if (searching) return results();
    if (pageLoad.waiting) {
      return (
        <View className="gap-3" testID="chats.loading">
          <Skeleton className="h-16 w-full rounded" />
          <Skeleton className="h-16 w-full rounded" />
          <Skeleton className="h-16 w-full rounded" />
        </View>
      );
    }
    if (pageLoad.error && rows.length === 0) {
      return (
        <View className="gap-3">
          <ErrorText testID="chats.error">{errorText(t, pageLoad.error)}</ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="chats.retry"
            onPress={pageLoad.retry}
          />
        </View>
      );
    }
    if (rows.length === 0) {
      // ES3: matches without chats, or nothing yet.
      const withMatches = matches.length > 0;
      return (
        <View className="gap-2" testID={withMatches ? 'chats.empty.matches' : 'chats.empty'}>
          <Text variant="h3">{t(withMatches ? 'chats.es3.matches' : 'chats.es3.none')}</Text>
          <Text muted>{t(withMatches ? 'chats.es3.matches.body' : 'chats.es3.none.body')}</Text>
        </View>
      );
    }
    return (
      <>
        <View testID="chats.list">
          {rows.map((row) => (
            <ChatRow key={row.conversation_id} row={row} now={readAt} locale={locale} />
          ))}
        </View>
        {moreFailed ? (
          <View className="mt-3">
            <ErrorText testID="chats.moreFailed">{moreFailed}</ErrorText>
          </View>
        ) : null}
        {cursor ? (
          <View className="mt-4">
            <Button
              label={t('chats.more')}
              variant="secondary"
              testID="chats.more"
              disabled={loadingMore || online === false}
              onPress={() => void loadMore()}
            />
          </View>
        ) : null}
      </>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D8">
      <ScrollView contentContainerClassName="grow px-4 pb-8">
        <Text ref={titleRef} variant="h2" className="pt-2" accessibilityRole="header">
          {t('chats.title')}
        </Text>
        {online === false && page.data ? (
          <Text variant="caption" muted testID="chats.age">
            {fillMessage(t('chats.offlineAge'), {
              time: rowTime(new Date(readAt).toISOString(), readAt, locale),
            })}
          </Text>
        ) : null}
        {entitlements.data?.entitlements['chat.full'] === false ? (
          <Text variant="body-sm" muted className="mt-2" testID="chats.upsell">
            {t('chats.upsell')}
          </Text>
        ) : null}
        <View className="mt-3">
          <TextField
            label={t('chats.search')}
            value={query}
            onChangeText={setQuery}
            autoCorrect={false}
            returnKeyType="search"
            // P-1013 (TRX-789): `q` takes at most CONVERSATION_SEARCH_MAX characters (422 beyond).
            maxLength={CONVERSATION_SEARCH_MAX}
            testID="chats-search"
          />
        </View>
        {matches.length > 0 && !searching ? (
          <View className="mt-4 gap-2" testID="chats.fresh">
            <Text variant="label" muted>
              {t('chats.fresh')}
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View className="flex-row gap-3">
                {matches.map((match) => (
                  <FreshTile key={match.id} match={match} now={fresh.dataUpdatedAt} />
                ))}
              </View>
            </ScrollView>
          </View>
        ) : null}
        {hasRequests ? (
          <Pressable
            className="mt-4 min-h-12 flex-row items-center justify-between rounded border border-border px-3"
            accessibilityRole="button"
            onPress={() => router.push('/messages/requests')}
            testID="chats.requests"
          >
            <Text className="font-title">{t('requests.title')}</Text>
            <View className="flex-row items-center gap-2">
              {requestsWaiting ? (
                <Text muted testID="chats.requests.count">
                  {requestsWaiting}
                </Text>
              ) : null}
              <Text muted>›</Text>
            </View>
          </Pressable>
        ) : null}
        <View className="mt-4 flex-1">{conversations()}</View>
      </ScrollView>
    </SafeAreaView>
  );
}

/** A fresh match: photo, name and the hours its intro has left; opens the match (D5). */
const FreshTile = ({ match, now }: { match: FreshMatch; now: number }) => {
  const t = useTranslate();
  const router = useRouter();
  const hours = hoursLeft(match.intro_expires_at, now);
  const left = hours === null ? null : fillMessage(t('chats.hoursLeft'), { hours });
  return (
    <Pressable
      className="w-20 items-center gap-1"
      accessibilityRole="button"
      accessibilityLabel={left ? `${match.other.nickname}, ${left}` : match.other.nickname}
      onPress={() => router.push(`/match/${match.id}`)}
      testID={`chats.fresh.${match.id}`}
    >
      <View className="h-16 w-16 overflow-hidden rounded-full bg-border">
        {avatarOf(match.other) ? (
          <RemoteImage {...avatarOf(match.other)!} className="h-full w-full" />
        ) : null}
      </View>
      <Text variant="caption" numberOfLines={1}>
        {match.other.nickname}
      </Text>
      {left ? (
        <Text variant="caption" muted numberOfLines={1}>
          {left}
        </Text>
      ) : null}
    </Pressable>
  );
};

/** A search hit: the conversation's name and, for a message hit, the message and its time. */
const SearchRow = ({ hit, now, locale }: { hit: SearchHit; now: number; locale: string }) => {
  const t = useTranslate();
  const router = useRouter();
  const name = hit.other_nickname ?? t('chats.hiddenMember');
  const time = hit.message_created_at ? rowTime(hit.message_created_at, now, locale) : null;
  const label = [name, hit.message_preview, time].filter(Boolean).join(', ');
  return (
    <Pressable
      className="min-h-16 justify-center gap-0.5 border-b border-border py-3"
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => router.push(`/chat/${hit.conversation_id}`)}
      testID={`chats.hit.${hit.conversation_id}.${hit.message_id ?? 'name'}`}
    >
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 font-title" numberOfLines={1}>
          {name}
        </Text>
        {time ? (
          <Text variant="caption" muted>
            {time}
          </Text>
        ) : null}
      </View>
      {hit.message_preview ? (
        <Text variant="body-sm" muted numberOfLines={2}>
          {hit.message_preview}
        </Text>
      ) : null}
    </Pressable>
  );
};

/**
 * A conversation: name (a placeholder when hidden or blocked), photo, last message, time, unread
 * count, muted, read-only. A button read as one element with name, unread count and time
 * (PLAN §6); it opens the thread (D9), or H8 while it is still a request (P-0815).
 */
const ChatRowView = ({
  row,
  now,
  locale,
}: {
  row: ConversationRow;
  now: number;
  locale: string;
}) => {
  // P-1104: the 256 px avatar size, cached by the photo's media id.
  const rowAvatar = avatar(row.other_photo_url, row.other_photo_variants, row.other_photo_media_id);
  const t = useTranslate();
  const router = useRouter();
  const name = row.other_nickname ?? t('chats.hiddenMember');
  const time = row.last_message_at ? rowTime(row.last_message_at, now, locale) : null;
  const unread =
    row.unread_count > 0 ? fillMessage(t('chats.unread'), { count: row.unread_count }) : null;
  const label = [name, unread, time].filter(Boolean).join(', ');
  return (
    <Pressable
      className="min-h-16 flex-row items-center gap-3 border-b border-border py-3"
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() =>
        router.push(
          row.state === 'request'
            ? `/messages/${row.conversation_id}`
            : `/chat/${row.conversation_id}`,
        )
      }
      testID={`chats.row.${row.conversation_id}`}
    >
      <View className="h-12 w-12 overflow-hidden rounded-full bg-border">
        {rowAvatar ? (
          <RemoteImage
            {...rowAvatar}
            className="h-full w-full"
            testID={`chats.row.${row.conversation_id}.photo`}
          />
        ) : null}
      </View>
      <View className="flex-1 gap-0.5">
        <View className="flex-row items-center gap-2">
          <Text className="flex-1 font-title" numberOfLines={1}>
            {name}
          </Text>
          {time ? (
            <Text variant="caption" muted>
              {time}
            </Text>
          ) : null}
        </View>
        <View className="flex-row items-center gap-2">
          <Text
            variant="body-sm"
            muted={row.unread_count === 0}
            className="flex-1"
            numberOfLines={1}
          >
            {row.read_only_reason
              ? t(`chats.readOnly.${row.read_only_reason}`)
              : (row.last_message_preview ?? t('chats.noMessages'))}
          </Text>
          {row.muted ? (
            <Text variant="caption" muted testID={`chats.muted.${row.conversation_id}`}>
              {t('chats.muted')}
            </Text>
          ) : null}
          {row.unread_count > 0 ? (
            <View
              className="min-w-6 items-center rounded-full bg-inverse-bg px-1.5"
              testID={`chats.unread.${row.conversation_id}`}
            >
              <Text variant="caption" className="text-inverse-fg">
                {row.unread_count > 99 ? '99+' : String(row.unread_count)}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
};

/** P-1103 (survey P-1097 item 2a): redrawn only when its own props change. */
const ChatRow = memo(ChatRowView);
