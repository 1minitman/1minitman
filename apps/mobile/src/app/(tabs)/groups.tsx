import { GROUP_NAME_MAX, GROUP_TOPICS } from '@1minitman/contracts';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { memo, useEffect, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, View, type Text as NativeText } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { rowTime } from '@/lib/chats';
import { fillMessage } from '@/lib/format';
import {
  GROUP_LIST_EVENTS,
  GROUP_SEARCH_PAUSE_MS,
  GROUPS_KEY,
  groupsCalls,
  groupsKey,
  unreadLabel,
  type GroupCard,
  type GroupTopic,
  type GroupsQuery,
} from '@/lib/groups';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRefetchOnFocus } from '@/lib/intros';
import { useIsOnline } from '@/lib/network';
import { realtime, useRealtimePoll } from '@/lib/realtime/realtime';
import { usePreferencesStore } from '@/stores/preferences';
import { useFocusOnMount } from '@/lib/a11y-focus';
import { useLoadState } from '@/lib/load-state';

/** One list (mine, or the ones to discover), paged, kept current while the socket is down. */
const useGroupsList = (query: GroupsQuery) => {
  const poll = useRealtimePoll();
  return useInfiniteQuery({
    queryKey: groupsKey(query),
    queryFn: ({ pageParam }) => groupsCalls.list(query, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
    refetchInterval: poll,
  });
};

/**
 * D12 Groups with ES4 (MOD-12-MOB-01, P-0867). "My groups" (`GET /v1/groups?mine=true`) with each
 * one's unread count and a "Request sent" tag while a join waits for approval; then the groups to
 * discover, nearest first (`near=true`), narrowed by topic chips or a search (`q`, after a pause; it
 * replaces the nearest-first list). Each row reads as one item: name, topic, members, unread.
 * ES4: none nearby, or no group matching the search. Offline keeps the last list read, with its age
 * (in memory only, like Chats). The socket's group events read the lists again, and they poll while
 * it is down (P-0810). A row opens the group's room (D13, P-0868). Not yet: creating one and ES4's "create a group with this name" (MOD-12-MOB-02, waiting for owner decisions), and
 * no distance is shown (ordering only, coordinator, 22 Dec 2026). Copy: GAP-MOD12-50.
 */
export default function GroupsScreen() {
  // P-1076: the screen's title takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline();
  const select = useHaptic('selection');
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [topic, setTopic] = useState<GroupTopic | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), GROUP_SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const mine = useGroupsList({ mine: true });
  const discover = useGroupsList(searched ? { q: searched, topic } : { near: true, topic });
  useRefetchOnFocus(mine.refetch);

  useEffect(() => {
    const bus = realtime().bus;
    const offs = [
      ...GROUP_LIST_EVENTS.all.map((type) =>
        bus.on(type, () => void queryClient.invalidateQueries({ queryKey: GROUPS_KEY })),
      ),
      ...GROUP_LIST_EVENTS.mine.map((type) =>
        bus.on(
          type,
          () => void queryClient.invalidateQueries({ queryKey: groupsKey({ mine: true }) }),
        ),
      ),
    ];
    return () => offs.forEach((off) => off());
  }, [queryClient]);

  const myGroups = (mine.data?.pages ?? []).flatMap((page) => page.items);
  const found = (discover.data?.pages ?? []).flatMap((page) => page.items);

  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const discoverLoad = useLoadState(discover);
  const discoverBody = () => {
    if (discoverLoad.waiting) {
      return (
        <View className="gap-3" testID="groups.loading">
          <Skeleton className="h-16 w-full rounded" />
          <Skeleton className="h-16 w-full rounded" />
        </View>
      );
    }
    if (discoverLoad.error && found.length === 0) {
      // P-1013 (TRX-789) M6: groups turned off (404 `feature_disabled`, a flag race) say so with no
      // Retry, which could not succeed.
      const featureOff = discoverLoad.error.reason === 'feature_disabled';
      return (
        <View className="gap-3">
          <ErrorText testID="groups.error">{errorText(t, discoverLoad.error)}</ErrorText>
          {featureOff ? null : (
            <Button
              label={t('common.retry')}
              variant="secondary"
              testID="groups.retry"
              onPress={discoverLoad.retry}
            />
          )}
        </View>
      );
    }
    if (found.length === 0) {
      // ES4: nothing nearby, or nothing matching the search (creating one waits for MOB-02).
      return (
        <View className="gap-1" testID={searched ? 'groups.es4.search' : 'groups.es4.none'}>
          <Text variant="h3" accessibilityLiveRegion="polite">
            {searched
              ? fillMessage(t('groups.es4.search'), { query: searched })
              : t('groups.es4.none')}
          </Text>
          <Text muted>{t(searched ? 'groups.es4.search.body' : 'groups.es4.none.body')}</Text>
        </View>
      );
    }
    return (
      <View testID="groups.discover.list">
        {found.map((group) => (
          <GroupRow key={group.id} group={group} />
        ))}
        {discover.hasNextPage ? (
          <View className="mt-3">
            <Button
              label={t('chats.more')}
              variant="secondary"
              testID="groups.more"
              disabled={discover.isFetchingNextPage || online === false}
              onPress={() => void discover.fetchNextPage()}
            />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D12">
      <ScrollView contentContainerClassName="grow gap-4 px-4 pb-8">
        <Text ref={titleRef} variant="h2" className="pt-2" accessibilityRole="header">
          {t('groups.title')}
        </Text>
        {online === false && discover.data ? (
          <Text variant="caption" muted testID="groups.age">
            {fillMessage(t('chats.offlineAge'), {
              time: rowTime(
                new Date(discover.dataUpdatedAt).toISOString(),
                discover.dataUpdatedAt,
                locale,
              ),
            })}
          </Text>
        ) : null}
        {!searched && myGroups.length > 0 ? (
          <View className="gap-1" testID="groups.mine">
            <Text variant="label" muted>
              {t('groups.mine')}
            </Text>
            {myGroups.map((group) => (
              <GroupRow key={group.id} group={group} mine />
            ))}
          </View>
        ) : null}
        <View className="gap-2">
          <Text variant="label" muted>
            {t('groups.discover')}
          </Text>
          <TextField
            label={t('groups.search')}
            value={query}
            onChangeText={setQuery}
            // The server takes at most a group name's length (GROUP_NAME_MAX) as `q`.
            maxLength={GROUP_NAME_MAX}
            autoCorrect={false}
            returnKeyType="search"
            testID="es4-q"
          />
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View className="flex-row gap-2" accessibilityRole="radiogroup">
              {GROUP_TOPICS.map((key) => (
                <Pressable
                  key={key}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: topic === key }}
                  className={`min-h-12 justify-center rounded-full px-3 ${
                    topic === key ? 'bg-inverse-bg' : 'border border-border-strong'
                  }`}
                  onPress={() => {
                    select();
                    setTopic(topic === key ? null : key);
                  }}
                  testID={`groups.topic.${key}`}
                >
                  <Text className={topic === key ? 'text-inverse-fg' : undefined}>
                    {t(`groups.topic.${key}`)}
                  </Text>
                </Pressable>
              ))}
            </View>
          </ScrollView>
        </View>
        <View className="flex-1">{discoverBody()}</View>
      </ScrollView>
    </SafeAreaView>
  );
}

/**
 * A group: icon, name, topic and member count, and for the member's own groups the unread count or
 * that their request waits. A button read as "name, n members, n unread" that opens D13
 * (P-0868). No distance is shown. The icon is a generic one while the icon set is not
 * chosen (GAP-MOD12-26).
 */
const GroupRowView = ({ group, mine = false }: { group: GroupCard; mine?: boolean }) => {
  const t = useTranslate();
  const router = useRouter();
  const members = fillMessage(t('groups.memberCount'), { count: group.member_count });
  const unread = mine && group.my && group.my.unread_count > 0 ? group.my.unread_count : 0;
  const pending = group.my?.status === 'pending_approval';
  const label = [
    group.name,
    members,
    unread > 0 ? fillMessage(t('chats.unread'), { count: unread }) : null,
    pending ? t('groups.pending') : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <Pressable
      className="min-h-16 flex-row items-center gap-3 border-b border-border py-3"
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => router.push(`/group/${group.id}`)}
      testID={`groups.row.${group.id}`}
    >
      <View className="h-12 w-12 items-center justify-center rounded-full bg-border">
        <Text muted>{group.name.slice(0, 1).toUpperCase()}</Text>
      </View>
      <View className="flex-1 gap-0.5">
        <Text className="font-title" numberOfLines={1}>
          {group.name}
        </Text>
        <Text variant="body-sm" muted numberOfLines={1}>
          {`${t(`groups.topic.${group.topic}`)} · ${members}`}
        </Text>
      </View>
      {pending ? (
        <Text variant="caption" muted testID={`groups.pending.${group.id}`}>
          {t('groups.pending')}
        </Text>
      ) : null}
      {unread > 0 ? (
        <View
          className="min-w-6 items-center rounded-full bg-inverse-bg px-1.5"
          testID={`groups.unread.${group.id}`}
        >
          <Text variant="caption" className="text-inverse-fg">
            {unreadLabel(unread)}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
};

/** P-1103 (survey P-1097 item 2a): redrawn only when its own props change. */
const GroupRow = memo(GroupRowView);
