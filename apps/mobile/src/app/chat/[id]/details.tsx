import { CONVERSATION_SEARCH_MAX } from '@1minitman/contracts';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { Pressable, Switch, View } from 'react-native';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY, chatsCalls, rowTime } from '@/lib/chats';
import { discoveryCalls } from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import {
  SEARCH_MIN,
  mediaKey,
  searchKey,
  threadCalls,
  threadKey,
  type ConversationChange,
  type Participant,
  type ThreadData,
} from '@/lib/thread';
import { useThread } from '@/lib/use-thread';
import { usePreferencesStore } from '@/stores/preferences';
import { handOffSheet } from '@/lib/safety';
import { RemoteImage } from '@/components/remote-image';

/** Search in this chat waits for a pause in typing, as D8's does. */
const SEARCH_PAUSE_MS = 300;

type Receipts = 'default' | 'on' | 'off';
const receiptsOf = (value: boolean | null): Receipts =>
  value === null ? 'default' : value ? 'on' : 'off';
const RECEIPTS = [
  { value: 'default', send: null, key: 'chat.details.receipts.default' },
  { value: 'on', send: true, key: 'chat.details.receipts.on' },
  { value: 'off', send: false, key: 'chat.details.receipts.off' },
] as const satisfies readonly { value: Receipts; send: boolean | null; key: string }[];

/**
 * D10 Chat details (MOD-08-MOB-05, P-0814). The other member (name, age, verified, from their
 * Spec; who they are comes from the thread's `other`, P-0837, P-0841),
 * mute and archive (`PATCH /v1/conversations/{id}`), whether this chat sends read receipts ("Use
 * my default" follows the member's setting), search in this chat, the shared media
 * (`GET /v1/conversations/{id}/media`; viewing full size is P-0817), Report and Block (H3, H4) and
 * Unmatch. Unmatch is final for both members: an explicit confirm with the `warning` haptic,
 * online only, never queued (`POST /v1/matches/{id}/unmatch`), by the thread's `match_id` (P-0837);
 * a Direct Spec chat has no match, so it has no Unmatch.
 * Nothing paid is offered here (GAP-MOD07-37); the date plan row waits for MOD-13.
 */
export default function ChatDetailsScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline();
  const warn = useHaptic('warning');
  const { id } = useLocalSearchParams<{ id: string }>();
  const me =
    useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS }).data?.id ??
    null;
  const list = useQuery({ queryKey: CONVERSATIONS_KEY, queryFn: () => chatsCalls.conversations() });
  const row = list.data?.items.find((item) => item.conversation_id === id) ?? null;
  const { thread, participant, closed, other, matchId } = useThread(id, me);
  const otherId = other?.user_id ?? row?.other_user_id ?? null;
  const spec = useQuery({
    queryKey: ['discovery', 'spec', otherId],
    queryFn: () => discoveryCalls.spec(otherId!),
    enabled: otherId !== null,
  });

  const [saving, setSaving] = useState(false);
  const [changeFailed, setChangeFailed] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [unmatching, setUnmatching] = useState(false);
  const [unmatchFailed, setUnmatchFailed] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const searching = searched.length >= SEARCH_MIN;
  const search = useQuery({
    queryKey: searchKey(searched, id),
    queryFn: () => threadCalls.search(searched, null, id),
    enabled: searching,
  });
  const media = useInfiniteQuery({
    queryKey: mediaKey(id),
    queryFn: ({ pageParam }) => threadCalls.media(id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
  });

  const name =
    spec.data?.nickname ?? other?.nickname ?? row?.other_nickname ?? t('chats.hiddenMember');
  const setParticipant = (next: Participant) =>
    queryClient.setQueryData<ThreadData>(threadKey(id), (data) => {
      const [first, ...rest] = data?.pages ?? [];
      return data && first ? { ...data, pages: [{ ...first, participant: next }, ...rest] } : data;
    });

  // Mute, archive and receipts: shown at once, put back with the reason when the API refuses.
  const change = async (next: ConversationChange) => {
    if (!participant || saving) return null;
    const before = participant;
    setSaving(true);
    setChangeFailed(null);
    setParticipant({ ...before, ...next });
    try {
      const saved = await threadCalls.change(id, next);
      setParticipant(saved);
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      return saved;
    } catch (thrown) {
      setParticipant(before);
      setChangeFailed(errorText(t, toAppError(thrown)));
      return null;
    } finally {
      setSaving(false);
    }
  };
  const archive = async () => {
    if (await change({ archived: true })) router.replace('/(tabs)/chats');
  };

  const askUnmatch = () => {
    setUnmatchFailed(null);
    setConfirming(true);
    warn();
  };
  const unmatch = async () => {
    if (!matchId || unmatching || online === false) return;
    setUnmatching(true);
    setUnmatchFailed(null);
    try {
      await threadCalls.unmatch(matchId);
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      void queryClient.invalidateQueries({ queryKey: FRESH_MATCHES_KEY });
      router.replace('/(tabs)/chats');
    } catch (thrown) {
      setUnmatchFailed(errorText(t, toAppError(thrown)));
    } finally {
      setUnmatching(false);
    }
  };

  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D10">
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
        <Button
          label={t('chat.back')}
          variant="ghost"
          testID="details.back"
          onPress={() => router.back()}
        />
        <Text variant="title" className="flex-1" numberOfLines={1} accessibilityRole="header">
          {t('chat.details.title')}
        </Text>
      </View>
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-6 px-4 py-4">{body}</KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );

  if (thread.isPending) {
    return frame(
      <View testID="details.loading">
        <Skeleton className="h-24 w-full rounded" />
      </View>,
    );
  }
  if (thread.error && !participant) {
    return frame(
      <ErrorText testID="details.error">
        {toAppError(thread.error).reason === 'not_found'
          ? t('chat.unavailable')
          : errorText(t, toAppError(thread.error))}
      </ErrorText>,
    );
  }

  const isClosed = closed !== null || participant?.state === 'closed';
  const receipts = receiptsOf(participant?.send_read_receipts ?? null);
  const items = (media.data?.pages ?? []).flatMap((page) => page.items);
  const shown = items.filter((item) => item.url !== null);

  return frame(
    <>
      <View className="items-center gap-1" testID="details.member">
        <Text variant="h2">
          {spec.data ? fillMessage(t('chat.details.nameAge'), { name, age: spec.data.age }) : name}
        </Text>
        {(spec.data?.is_verified ?? other?.is_verified) ? (
          <Text variant="caption" muted testID="details.verified">
            {t('chat.details.verified')}
          </Text>
        ) : null}
      </View>

      {isClosed ? (
        <Text muted testID="details.closed">
          {t('chat.closed')}
        </Text>
      ) : participant ? (
        <View className="gap-3">
          <View className="flex-row items-center gap-3">
            <Text className="flex-1">{t('chat.details.mute')}</Text>
            <Switch
              value={participant.muted}
              disabled={saving}
              onValueChange={(on) => void change({ muted: on })}
              accessibilityLabel={t('chat.details.mute')}
              testID="details.mute"
            />
          </View>
          <View className="gap-2" accessibilityRole="radiogroup">
            <Text variant="label" muted>
              {t('chat.details.receipts')}
            </Text>
            {RECEIPTS.map((option) => (
              <Pressable
                key={option.value}
                accessibilityRole="radio"
                accessibilityState={{ checked: receipts === option.value, disabled: saving }}
                disabled={saving}
                className="min-h-12 flex-row items-center gap-3"
                onPress={() => void change({ send_read_receipts: option.send })}
                testID={`details.receipts.${option.value}`}
              >
                <Text>{receipts === option.value ? '●' : '○'}</Text>
                <Text>{t(option.key)}</Text>
              </Pressable>
            ))}
          </View>
          {changeFailed ? (
            <ErrorText testID="details.changeFailed">{changeFailed}</ErrorText>
          ) : null}
          <Button
            label={t('chat.details.archive')}
            variant="secondary"
            testID="details.archive"
            disabled={saving}
            onPress={() => void archive()}
          />
        </View>
      ) : null}

      <View className="gap-2">
        <TextField
          label={t('chat.details.search')}
          value={query}
          onChangeText={setQuery}
          autoCorrect={false}
          returnKeyType="search"
          // P-1013 (TRX-789): `q` takes at most CONVERSATION_SEARCH_MAX characters (422 beyond).
          maxLength={CONVERSATION_SEARCH_MAX}
          testID="d10-search"
        />
        {searching ? (
          search.isPending ? (
            <Skeleton className="h-12 w-full rounded" />
          ) : search.error ? (
            <ErrorText testID="details.search.error">
              {errorText(t, toAppError(search.error))}
            </ErrorText>
          ) : (search.data?.items ?? []).length === 0 ? (
            <Text muted testID="details.search.none">
              {fillMessage(t('chats.search.none'), { query: searched })}
            </Text>
          ) : (
            <View testID="details.search.results">
              {(search.data?.items ?? []).map((hit) => (
                <Pressable
                  key={hit.message_id ?? hit.conversation_id}
                  accessibilityRole="button"
                  accessibilityLabel={[
                    hit.message_preview,
                    hit.message_created_at
                      ? rowTime(hit.message_created_at, search.dataUpdatedAt, locale)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  className="min-h-12 justify-center border-b border-border py-2"
                  onPress={() => router.back()}
                  testID={`details.hit.${hit.message_id ?? 'name'}`}
                >
                  <Text numberOfLines={2}>{hit.message_preview ?? name}</Text>
                </Pressable>
              ))}
            </View>
          )
        ) : null}
      </View>

      <View className="gap-2" testID="details.media">
        <Text variant="label" muted>
          {t('chat.details.media')}
        </Text>
        {media.isPending ? (
          <Skeleton className="h-20 w-full rounded" />
        ) : media.error ? (
          <ErrorText testID="details.media.error">
            {errorText(t, toAppError(media.error))}
          </ErrorText>
        ) : shown.length === 0 ? (
          <Text muted testID="details.media.none">
            {t('chat.details.media.none')}
          </Text>
        ) : (
          <View className="flex-row flex-wrap gap-1">
            {shown.map((item) => (
              <RemoteImage
                key={item.id}
                uri={item.url!}
                className="h-24 w-24 rounded"
                accessibilityLabel={fillMessage(t('chat.details.media.item'), {
                  time: rowTime(item.created_at, media.dataUpdatedAt, locale),
                })}
                testID={`details.media.${item.id}`}
              />
            ))}
          </View>
        )}
        {media.hasNextPage ? (
          <Button
            label={t('chats.more')}
            variant="secondary"
            testID="details.media.more"
            disabled={media.isFetchingNextPage || online === false}
            onPress={() => void media.fetchNextPage()}
          />
        ) : null}
      </View>

      {otherId ? (
        <View className="gap-2">
          <Button
            label={fillMessage(t('chat.report'), { name })}
            variant="secondary"
            testID="details.report"
            onPress={() => {
              handOffSheet(otherId, { name });
              router.push({
                pathname: '/report/[userId]',
                params: { userId: otherId, context: 'chat_actions' },
              });
            }}
          />
          <Button
            label={fillMessage(t('chat.block'), { name })}
            variant="secondary"
            testID="details.block"
            onPress={() => {
              handOffSheet(otherId, { name });
              router.push({
                pathname: '/block/[userId]',
                params: { userId: otherId, surface: 'chat_actions' },
              });
            }}
          />
        </View>
      ) : null}

      {matchId && !isClosed ? (
        confirming ? (
          <View
            className="gap-3 rounded border border-border-strong p-4"
            accessibilityRole="alert"
            testID="details.unmatch.confirm"
          >
            <Text variant="title">{fillMessage(t('chat.details.unmatch.title'), { name })}</Text>
            <Text muted>{t('chat.details.unmatch.body')}</Text>
            {online === false ? (
              <Text variant="caption" muted testID="details.unmatch.offline">
                {t('chat.details.unmatch.offline')}
              </Text>
            ) : null}
            {unmatchFailed ? (
              <ErrorText testID="details.unmatch.failed">{unmatchFailed}</ErrorText>
            ) : null}
            <Button
              label={t('chat.details.unmatch.yes')}
              testID="details.unmatch.yes"
              disabled={unmatching || online === false}
              onPress={() => void unmatch()}
            />
            <Button
              label={t('chat.details.unmatch.keep')}
              variant="secondary"
              testID="details.unmatch.keep"
              onPress={() => setConfirming(false)}
            />
          </View>
        ) : (
          <Button
            label={t('chat.details.unmatch')}
            variant="secondary"
            testID="details.unmatch"
            onPress={askUnmatch}
          />
        )
      ) : null}
    </>,
  );
}
