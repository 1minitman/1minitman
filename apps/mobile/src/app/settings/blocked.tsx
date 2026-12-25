import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { UndoToast } from '@/components/undo-toast';
import { useConfig } from '@/lib/config';
import { discoveryCalls } from '@/lib/discovery';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { messageOr, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  BLOCKED_KEY,
  blockCalls,
  HIDDEN_KEY,
  listCalls,
  noteBlocked,
  noteUnblocked,
  type BlockedPage,
  type HiddenPage,
} from '@/lib/safety';

type Undo = { kind: 'unblocked' | 'unhidden'; userId: string; name: string; until: string };

/** The toast's length when config has none: the design default (`block.undo_seconds`, 6 s). */
const UNDO_SECONDS_DEFAULT = 6;

/** When an Undo offered now ends (called from the handlers, never during render). */
const undoDeadline = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

/**
 * H5 Blocked & hidden (MOD-09-MOB-03, P-0751, TRX-528; plan §7 row 3), from D17. Two lists, newest
 * first, a page at a time: the people the member blocked (`GET /v1/me/blocked`), with Unblock, and
 * the people they hid (`GET /v1/me/hidden`, P-0752), with Unhide; each button names the person. A
 * person no longer shown (deleted, or hidden by their own block) has no name or photo: the row says
 * so and can still be undone. Unblock and Unhide go at once and offer Undo for `block.undo_seconds`
 * (public config, 6 s by default) with the `selection` haptic: Undo of an unblock blocks again with
 * the `blocked_list` surface (P-0755), Undo of an unhide hides again. Online only (never queued);
 * offline the lists stay readable from what was last read and the buttons are off.
 */
export default function BlockedAndHidden() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const undoSeconds = useConfig(
    'block.undo_seconds',
    z.number().int().positive(),
    UNDO_SECONDS_DEFAULT,
  );
  const blocked = useInfiniteQuery({
    queryKey: BLOCKED_KEY,
    queryFn: ({ pageParam }) => listCalls.blocked(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page: BlockedPage) => (page.has_more ? page.next_cursor : null),
  });
  const hidden = useInfiniteQuery({
    queryKey: HIDDEN_KEY,
    queryFn: ({ pageParam }) => listCalls.hidden(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page: HiddenPage) => (page.has_more ? page.next_cursor : null),
  });
  const [undo, setUndo] = useState<Undo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  const nameOf = (nickname: string | null) => nickname ?? t('h5.unknown');
  const say = (thrown: unknown) =>
    setError(messageOr(t, messageKeyFor(toAppError(thrown)), 'error.internal'));

  const act = async (work: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (thrown) {
      say(thrown);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  /** Drops a person from a list's cached pages at once (the next read agrees). */
  const drop = <P extends { items: { user_id: string }[] }>(key: readonly string[], id: string) =>
    queryClient.setQueryData<InfiniteData<P>>(key, (data) =>
      data
        ? {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              items: page.items.filter((item) => item.user_id !== id),
            })),
          }
        : data,
    );

  const deadline = () => undoDeadline(undoSeconds);

  /**
   * P-1013 (TRX-789) M10: a 404 means the row is already gone (undone elsewhere, or expired): it is
   * dropped and the list read again, with no error and no Undo (nothing was changed here). Any
   * other failure goes on to `act`, which says why and keeps the row.
   */
  const unlessGone = async <P extends { items: { user_id: string }[] }>(
    key: readonly string[],
    userId: string,
    work: () => Promise<void>,
  ) => {
    try {
      await work();
      return true;
    } catch (thrown) {
      if (toAppError(thrown).status !== 404) throw thrown;
      drop<P>(key, userId);
      void queryClient.invalidateQueries({ queryKey: key });
      return false;
    }
  };

  const unblock = (blockId: string, userId: string, name: string) =>
    act(async () => {
      if (!(await unlessGone<BlockedPage>(BLOCKED_KEY, userId, () => blockCalls.unblock(blockId))))
        return;
      // D4 shows this member again (P-0981).
      noteUnblocked(userId);
      drop<BlockedPage>(BLOCKED_KEY, userId);
      setUndo({ kind: 'unblocked', userId, name, until: deadline() });
      void queryClient.invalidateQueries();
    });

  const unhide = (userId: string, name: string) =>
    act(async () => {
      if (!(await unlessGone<HiddenPage>(HIDDEN_KEY, userId, () => listCalls.unhide(userId))))
        return;
      drop<HiddenPage>(HIDDEN_KEY, userId);
      setUndo({ kind: 'unhidden', userId, name, until: deadline() });
      void queryClient.invalidateQueries();
    });

  const undoLast = () =>
    act(async () => {
      if (!undo) return;
      select();
      if (undo.kind === 'unblocked') {
        await blockCalls.block(undo.userId, 'blocked_list');
        noteBlocked(undo.userId);
      } else await discoveryCalls.hide(undo.userId);
      setUndo(null);
      void queryClient.invalidateQueries();
    });

  const expire = useCallback(() => setUndo(null), []);

  const blockedPeople = blocked.data?.pages.flatMap((page) => page.items) ?? [];
  const hiddenPeople = hidden.data?.pages.flatMap((page) => page.items) ?? [];

  const section = <T,>(props: {
    title: string;
    empty: string;
    query: typeof blocked | typeof hidden;
    items: T[];
    row: (item: T) => React.ReactNode;
    testID: string;
  }) => (
    <View className="gap-2" testID={props.testID}>
      <Text variant="label" muted accessibilityRole="header">
        {props.title}
      </Text>
      {props.query.data ? (
        props.items.length === 0 ? (
          <Text muted testID={`${props.testID}.empty`}>
            {props.empty}
          </Text>
        ) : (
          <>
            {props.items.map(props.row)}
            {props.query.hasNextPage ? (
              <Button
                label={t('h5.more')}
                variant="ghost"
                onPress={() => void props.query.fetchNextPage()}
                disabled={props.query.isFetchingNextPage}
                testID={`${props.testID}.more`}
              />
            ) : null}
          </>
        )
      ) : props.query.error ? (
        <View className="gap-2">
          <ErrorText testID={`${props.testID}.error`}>
            {messageOr(t, messageKeyFor(toAppError(props.query.error)), 'error.internal')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            onPress={() => void props.query.refetch()}
            testID={`${props.testID}.retry`}
          />
        </View>
      ) : (
        <View className="gap-2" testID={`${props.testID}.loading`}>
          <Skeleton className="h-11 w-full rounded" />
          <Skeleton className="h-11 w-full rounded" />
        </View>
      )}
    </View>
  );

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H5">
      <View className="px-4">
        <AuthHeader onBack={() => router.back()} title={t('h5.title')} />
      </View>
      <ScrollView contentContainerClassName="gap-6 px-4 pb-8">
        {!online ? (
          <Text muted testID="h5.offline">
            {t('h5.offline')}
          </Text>
        ) : null}
        {section({
          title: t('h5.blocked'),
          empty: t('h5.blocked.empty'),
          query: blocked,
          items: blockedPeople,
          testID: 'h5.blocked',
          row: (person) => {
            const name = nameOf(person.nickname);
            return (
              <View
                key={person.block_id}
                className="min-h-touch flex-row items-center gap-3 border-b border-border"
              >
                <Text className="flex-1">{name}</Text>
                <Button
                  label={fillMessage(t('h5.unblock'), { name })}
                  variant="secondary"
                  onPress={() => void unblock(person.block_id, person.user_id, name)}
                  disabled={busy || !online}
                  testID={`h5.unblock.${person.user_id}`}
                />
              </View>
            );
          },
        })}
        {section({
          title: t('h5.hidden'),
          empty: t('h5.hidden.empty'),
          query: hidden,
          items: hiddenPeople,
          testID: 'h5.hidden',
          row: (person) => {
            const name = nameOf(person.nickname);
            return (
              <View
                key={person.user_id}
                className="min-h-touch flex-row items-center gap-3 border-b border-border"
              >
                <Text className="flex-1">{name}</Text>
                <Button
                  label={fillMessage(t('h5.unhide'), { name })}
                  variant="secondary"
                  onPress={() => void unhide(person.user_id, name)}
                  disabled={busy || !online}
                  testID={`h5.unhide.${person.user_id}`}
                />
              </View>
            );
          },
        })}
        {error ? <ErrorText testID="h5.error">{error}</ErrorText> : null}
      </ScrollView>
      {undo ? (
        <View className="px-4 pb-2">
          <UndoToast
            message={fillMessage(t(undo.kind === 'unblocked' ? 'h5.unblocked' : 'h5.unhidden'), {
              name: undo.name,
            })}
            undoLabel={t('h4.undo')}
            until={undo.until}
            onUndo={() => void undoLast()}
            onExpire={expire}
            disabled={busy || !online}
            testID="h5.toast"
          />
        </View>
      ) : null}
    </SafeAreaView>
  );
}
