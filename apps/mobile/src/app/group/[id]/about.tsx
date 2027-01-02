import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { Alert, Pressable, Switch, View } from 'react-native';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import {
  CANDIDATE_SEARCH_PAUSE_MS,
  groupAboutCalls,
  groupMembersKey,
  inviteCandidatesKey,
  roleTag,
  type InviteResult,
} from '@/lib/group-about';
import {
  groupKey,
  groupRoomCalls,
  groupUnavailable,
  isActiveMember,
  type GroupDetail,
} from '@/lib/group-room';
import { GROUPS_KEY } from '@/lib/groups';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { handOffSheet } from '@/lib/safety';

/**
 * D13A a group's details as a member sees them (MOD-12-MOB-04, P-0869), from D13's header. Anyone
 * who can see the group: its name, topic, description, rules, how it is joined and who posts, and
 * Report (H3 with `subject_type` `group` from `group_info`; the API names no member). An active
 * member also sees the members (paged, plain rows with the owner and admins marked: a member's
 * profile is not opened from a group, which would go round discovery's rules; coordinator, 23 Dec
 * 2026), Mute (no push for new messages), Invite people they have matched or chatted with (every
 * active member may, rule 15; each is invited or skipped with the reason) and Leave (confirmed; the
 * owner is told to hand the group on first, 409 `owner_cannot_leave`). Not here: the owner's
 * section (edit, roles, requests, transfer), waiting for owner decisions (GAP-MOD12-05, -07, -09,
 * -11, -26).
 */
export default function GroupAboutScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const { id } = useLocalSearchParams<{ id: string }>();
  const detail = useQuery({ queryKey: groupKey(id), queryFn: () => groupRoomCalls.detail(id) });
  const group = detail.data;
  const member = isActiveMember(group);
  const members = useInfiniteQuery({
    queryKey: groupMembersKey(id),
    queryFn: ({ pageParam }) => groupAboutCalls.members(id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
    enabled: member,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setMembership = (membership: GroupDetail['my']) =>
    queryClient.setQueryData<GroupDetail>(groupKey(id), (data) =>
      data ? { ...data, my: membership } : data,
    );
  const refreshLists = () =>
    queryClient.invalidateQueries({
      queryKey: GROUPS_KEY,
      predicate: (query) => query.queryKey[1] !== 'room',
    });

  const mute = async (muted: boolean) => {
    setError(null);
    setBusy(true);
    try {
      setMembership(await groupAboutCalls.mute(id, muted));
    } catch (thrown) {
      setError(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };
  const leave = () =>
    Alert.alert(t('groups.about.leaveTitle'), t('groups.about.leaveBody'), [
      { text: t('chat.cancel'), style: 'cancel' },
      {
        text: t('groups.about.leave'),
        style: 'destructive',
        onPress: () =>
          void (async () => {
            setError(null);
            setBusy(true);
            try {
              await groupAboutCalls.leave(id);
              void refreshLists();
              void queryClient.invalidateQueries({ queryKey: groupKey(id) });
              router.replace('/groups');
            } catch (thrown) {
              const why = toAppError(thrown);
              setError(
                why.reason === 'owner_cannot_leave'
                  ? t('groups.about.ownerLeave')
                  : errorText(t, why),
              );
            } finally {
              setBusy(false);
            }
          })(),
      },
    ]);

  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D13A">
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
        <Button
          label={t('chat.back')}
          variant="ghost"
          testID="about.back"
          onPress={() => router.back()}
        />
        <Text variant="title" className="flex-1" numberOfLines={1} accessibilityRole="header">
          {t('groups.about.title')}
        </Text>
      </View>
      {body}
    </SafeAreaView>
  );

  if (detail.isPending) {
    return frame(
      <View className="gap-3 p-4" testID="about.loading">
        <Skeleton className="h-10 w-2/3 rounded" />
        <Skeleton className="h-24 w-full rounded" />
      </View>,
    );
  }
  if (!group) {
    // P-1013 (TRX-789) M6: `feature_disabled` (groups off, 404) reads like `not_found`: no Retry.
    const reason = detail.error ? toAppError(detail.error).reason : 'not_found';
    return frame(
      <View className="gap-3 p-4">
        <ErrorText testID="about.error">
          {groupUnavailable(reason)
            ? t('groups.room.unavailable')
            : errorText(t, toAppError(detail.error))}
        </ErrorText>
        {groupUnavailable(reason) ? null : (
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="about.retry"
            onPress={() => void detail.refetch()}
          />
        )}
      </View>,
    );
  }

  const people = (members.data?.pages ?? []).flatMap((page) => page.items);
  return frame(
    <KeyboardSafe>
      <KeyboardScrollView contentContainerClassName="gap-5 p-4 pb-10">
        <View className="gap-1">
          <Text variant="h2" testID="about.name">
            {group.name}
          </Text>
          <Text muted testID="about.subtitle">
            {`${t(`groups.topic.${group.topic}`)} · ${fillMessage(t('groups.memberCount'), {
              count: group.member_count,
            })}`}
          </Text>
          {group.description ? <Text testID="about.description">{group.description}</Text> : null}
          <Text variant="body-sm" muted testID="about.joinRule">
            {t(`groups.about.joinRule.${group.join_rule}`)}
          </Text>
          <Text variant="body-sm" muted testID="about.postRule">
            {t(`groups.about.postRule.${group.post_rule}`)}
          </Text>
        </View>
        {group.rules.length > 0 ? (
          <View className="gap-1" testID="about.rules">
            <Text variant="label" muted>
              {t('groups.room.rules')}
            </Text>
            {group.rules.map((rule) => (
              <Text key={rule.position}>{`${rule.position}. ${rule.text}`}</Text>
            ))}
          </View>
        ) : null}

        {member && group.my ? (
          <View className="gap-3">
            <View className="min-h-touch flex-row items-center gap-3">
              <Text className="flex-1">{t('groups.about.mute')}</Text>
              <Switch
                accessibilityLabel={t('groups.about.mute')}
                value={group.my.muted}
                disabled={busy || !online}
                onValueChange={(muted) => void mute(muted)}
                testID="about.mute"
              />
            </View>
            {group.status === 'active' ? <InvitePeople groupId={id} online={online} /> : null}
          </View>
        ) : null}

        {member ? (
          <View className="gap-1" testID="about.members">
            <Text variant="label" muted>
              {t('groups.about.members')}
            </Text>
            {members.isPending ? (
              <Skeleton className="h-12 w-full rounded" />
            ) : members.error && people.length === 0 ? (
              <View className="gap-2">
                <ErrorText testID="about.members.error">
                  {errorText(t, toAppError(members.error))}
                </ErrorText>
                <Button
                  label={t('common.retry')}
                  variant="secondary"
                  testID="about.members.retry"
                  onPress={() => void members.refetch()}
                />
              </View>
            ) : (
              people.map((person) => {
                const tag = roleTag(person.role);
                const nickname = person.nickname ?? t('chats.hiddenMember');
                return (
                  <View
                    key={person.user_id}
                    className="min-h-12 flex-row items-center gap-3 border-b border-border py-2"
                    accessible
                    accessibilityLabel={
                      tag ? `${nickname}, ${t(`groups.about.role.${tag}`)}` : nickname
                    }
                    testID={`about.member.${person.user_id}`}
                  >
                    <Text className="flex-1" numberOfLines={1}>
                      {nickname}
                    </Text>
                    {tag ? (
                      <Text variant="caption" muted>
                        {t(`groups.about.role.${tag}`)}
                      </Text>
                    ) : null}
                  </View>
                );
              })
            )}
            {members.hasNextPage ? (
              <Button
                label={t('chats.more')}
                variant="secondary"
                testID="about.members.more"
                disabled={members.isFetchingNextPage || !online}
                onPress={() => void members.fetchNextPage()}
              />
            ) : null}
          </View>
        ) : null}

        {error ? <ErrorText testID="about.actionError">{error}</ErrorText> : null}
        <View className="gap-2">
          <Button
            label={t('groups.about.report')}
            variant="secondary"
            testID="about.report"
            onPress={() => {
              handOffSheet(group.id, { name: group.name });
              router.push({
                pathname: '/report/[userId]',
                params: {
                  userId: group.id,
                  context: 'group_info',
                  subjectType: 'group',
                  subjectId: group.id,
                },
              });
            }}
          />
          {member ? (
            <Button
              label={t('groups.about.leave')}
              variant="secondary"
              testID="about.leave"
              disabled={busy || !online}
              onPress={leave}
            />
          ) : null}
        </View>
      </KeyboardScrollView>
    </KeyboardSafe>,
  );
}

/**
 * Invite people (rule 15): those the member has matched or chatted with (blocks excluded by the
 * API), searched after a pause, chosen one by one, sent together. Each is invited or skipped, and
 * a skipped person's reason is shown (GAP-MOD12-18: "unavailable" never says why).
 */
const InvitePeople = ({ groupId, online }: { groupId: string; online: boolean }) => {
  const t = useTranslate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<InviteResult | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), CANDIDATE_SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const candidates = useInfiniteQuery({
    queryKey: inviteCandidatesKey(searched),
    queryFn: ({ pageParam }) => groupAboutCalls.candidates(searched, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
    enabled: open,
  });

  if (!open) {
    return (
      <Button
        label={t('groups.invite.open')}
        variant="secondary"
        testID="invite.open"
        onPress={() => setOpen(true)}
      />
    );
  }
  const people = (candidates.data?.pages ?? []).flatMap((page) => page.items);
  const send = async () => {
    if (chosen.size === 0 || sending) return;
    setSending(true);
    setError(null);
    try {
      const answer = await groupAboutCalls.invite(groupId, [...chosen]);
      setResult(answer);
      setChosen(new Set());
    } catch (thrown) {
      setError(errorText(t, toAppError(thrown)));
    } finally {
      setSending(false);
    }
  };
  const nameOf = (userId: string) =>
    people.find((person) => person.user_id === userId)?.nickname ?? t('chats.hiddenMember');

  return (
    <View className="gap-2" testID="invite">
      <TextField
        label={t('groups.invite.search')}
        value={query}
        onChangeText={setQuery}
        autoCorrect={false}
        maxLength={40}
        testID="invite.q"
      />
      {candidates.isPending ? (
        <Skeleton className="h-12 w-full rounded" />
      ) : candidates.error && people.length === 0 ? (
        <ErrorText testID="invite.error">{errorText(t, toAppError(candidates.error))}</ErrorText>
      ) : people.length === 0 ? (
        <Text muted testID="invite.none">
          {t('groups.invite.none')}
        </Text>
      ) : (
        people.map((person) => {
          const nickname = person.nickname ?? t('chats.hiddenMember');
          const checked = chosen.has(person.user_id);
          return (
            <Pressable
              key={person.user_id}
              accessibilityRole="checkbox"
              accessibilityState={{ checked }}
              accessibilityLabel={nickname}
              className="min-h-12 flex-row items-center gap-3 border-b border-border py-2"
              onPress={() =>
                setChosen((now) => {
                  const next = new Set(now);
                  if (next.has(person.user_id)) next.delete(person.user_id);
                  else next.add(person.user_id);
                  return next;
                })
              }
              testID={`invite.person.${person.user_id}`}
            >
              <Text className="flex-1" numberOfLines={1}>
                {nickname}
              </Text>
              <Text>{checked ? '✓' : ''}</Text>
            </Pressable>
          );
        })
      )}
      {candidates.hasNextPage ? (
        <Button
          label={t('chats.more')}
          variant="secondary"
          testID="invite.more"
          disabled={candidates.isFetchingNextPage || !online}
          onPress={() => void candidates.fetchNextPage()}
        />
      ) : null}
      <Button
        label={t('groups.invite.send')}
        testID="invite.send"
        disabled={chosen.size === 0 || sending || !online}
        onPress={() => void send()}
      />
      {error ? <ErrorText testID="invite.sendError">{error}</ErrorText> : null}
      {result ? (
        <View className="gap-1" accessibilityLiveRegion="polite" testID="invite.result">
          <Text>{fillMessage(t('groups.invite.sent'), { count: result.created.length })}</Text>
          {result.skipped.map((skip) => (
            <Text key={skip.user_id} muted testID={`invite.skipped.${skip.user_id}`}>
              {fillMessage(t('groups.invite.skipped'), {
                name: nameOf(skip.user_id),
                reason: t(`groups.invite.skip.${skip.reason}`),
              })}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
};
