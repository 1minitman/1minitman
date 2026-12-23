import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Image, Pressable, ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import {
  LIKES_SUMMARY_KEY,
  likesCalls,
  likesKey,
  type LikeItem,
  type LikesDirection,
} from '@/lib/likes';

const DIRECTIONS: readonly LikesDirection[] = ['received', 'sent'];

/**
 * D7 Likes (MOD-07-MOB-06, P-0679): who liked the member, and whom they liked, as two grids. A
 * received like the member's plan does not show (`blurred`) appears as its blurred image and its
 * kind only: never a name, an age or a sharp photo (rule 19). The paywall's explanation stays; its
 * button waits for its screen (GAP-MOD07-37). "Load more" while there is more. The "new likes"
 * line comes from the summary. ES2 when empty. A like that shows who opens their profile, D4
 * (P-0698); a blurred one opens nothing and carries no id.
 */
export default function LikesScreen() {
  const t = useTranslate();
  const [direction, setDirection] = useState<LikesDirection>('received');
  const [more, setMore] = useState<{
    direction: LikesDirection;
    items: LikeItem[];
    cursor: string | null;
  } | null>(null);
  const [moreFailed, setMoreFailed] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const page = useQuery({
    queryKey: likesKey(direction),
    queryFn: () => likesCalls.page(direction),
  });
  const summary = useQuery({ queryKey: LIKES_SUMMARY_KEY, queryFn: likesCalls.summary });

  const extra = more && more.direction === direction ? more : null;
  const items = [...(page.data?.items ?? []), ...(extra?.items ?? [])];
  const cursor = extra ? extra.cursor : (page.data?.next_cursor ?? null);
  const blurred = items.some((item) => item.blurred);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreFailed(null);
    try {
      const next = await likesCalls.page(direction, cursor);
      setMore({
        direction,
        items: [...(extra?.items ?? []), ...next.items],
        cursor: next.next_cursor,
      });
    } catch (thrown) {
      setMoreFailed(messageOr(t, messageKeyFor(toAppError(thrown)), 'error.internal'));
    } finally {
      setLoadingMore(false);
    }
  };

  const body = () => {
    if (page.isPending) {
      return (
        <View className="flex-row flex-wrap gap-3" testID="likes.loading">
          <Skeleton className="aspect-[3/4] w-[47%] rounded" />
          <Skeleton className="aspect-[3/4] w-[47%] rounded" />
        </View>
      );
    }
    if (page.error) {
      return (
        <View className="gap-3">
          <ErrorText testID="likes.error">
            {messageOr(t, messageKeyFor(toAppError(page.error)), 'error.internal')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="likes.retry"
            onPress={() => void page.refetch()}
          />
        </View>
      );
    }
    if (items.length === 0) {
      return (
        <View className="gap-2" testID="likes.empty">
          <Text variant="h3">{t(`likes.empty.${direction}`)}</Text>
          <Text muted>{t(`likes.empty.${direction}.body`)}</Text>
        </View>
      );
    }
    return (
      <>
        {blurred ? (
          <Text muted className="mb-3" testID="likes.blurredNote">
            {t('likes.blurredNote')}
          </Text>
        ) : null}
        <View className="flex-row flex-wrap gap-3" testID="likes.grid">
          {items.map((item, index) => (
            <LikeTile
              key={item.blurred ? `blurred-${index}` : item.user_id}
              item={item}
              index={index}
            />
          ))}
        </View>
        {moreFailed ? (
          <View className="mt-3">
            <ErrorText testID="likes.moreFailed">{moreFailed}</ErrorText>
          </View>
        ) : null}
        {cursor ? (
          <View className="mt-4">
            <Button
              label={t('likes.more')}
              variant="secondary"
              testID="likes.more"
              disabled={loadingMore}
              onPress={() => void loadMore()}
            />
          </View>
        ) : null}
      </>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D7">
      <ScrollView contentContainerClassName="grow px-4 pb-8">
        <Text variant="h2" className="pt-2">
          {t('likes.title')}
        </Text>
        {summary.data && summary.data.new_likes > 0 ? (
          <Text variant="body-sm" muted testID="likes.new">
            {fillMessage(t('likes.new'), { count: summary.data.new_likes })}
          </Text>
        ) : null}
        <View className="mt-3 flex-row gap-2" accessibilityRole="tablist" testID="likes.tabs">
          {DIRECTIONS.map((name) => (
            <Pressable
              key={name}
              accessibilityRole="tab"
              accessibilityState={{ selected: direction === name }}
              onPress={() => setDirection(name)}
              className={`min-h-11 justify-center rounded px-3 ${direction === name ? 'bg-inverse-bg' : 'border border-border'}`}
              testID={`likes.tab.${name}`}
            >
              <Text className={direction === name ? 'text-inverse-fg' : 'text-fg'}>
                {t(`likes.tab.${name}`)}
              </Text>
            </Pressable>
          ))}
        </View>
        <View className="mt-4 flex-1">{body()}</View>
      </ScrollView>
    </SafeAreaView>
  );
}

/**
 * One like. A blurred one shows its kind and its blurred image only, with no id in a link or a
 * label (rule 19): a plain view, except a "somewhat", which opens MF1's one-sided view ("Someone is
 * curious", P-0884; it carries no id either). One that shows who opens their profile (P-0698).
 */
const LikeTile = ({ item, index }: { item: LikeItem; index: number }) => {
  const t = useTranslate();
  const router = useRouter();
  const kind = t(`likes.kind.${item.kind}`);
  const photo = item.blurred ? item.blurred_photo_url : item.photo_url;
  const body = (
    <>
      <View className="aspect-[3/4] w-full bg-border">
        {photo ? (
          <Image
            source={{ uri: photo }}
            className="h-full w-full"
            blurRadius={item.blurred ? 20 : 0}
          />
        ) : null}
      </View>
      <View className="gap-0.5 p-2">
        {item.blurred ? null : (
          <Text className="font-title">{`${item.nickname}, ${item.age}`}</Text>
        )}
        <Text variant="caption" muted>
          {kind}
        </Text>
      </View>
    </>
  );
  const frame = 'w-[47%] overflow-hidden rounded border border-border';
  if (item.blurred && item.kind === 'somewhat') {
    return (
      <Pressable
        className={frame}
        accessibilityRole="button"
        accessibilityLabel={fillMessage(t('likes.blurred'), { kind })}
        onPress={() => router.push('/maybe')}
        testID={`likes.item.${index}`}
      >
        {body}
      </Pressable>
    );
  }
  if (item.blurred) {
    return (
      <View
        className={frame}
        accessible
        accessibilityLabel={fillMessage(t('likes.blurred'), { kind })}
        testID={`likes.item.${index}`}
      >
        {body}
      </View>
    );
  }
  return (
    <Pressable
      className={frame}
      accessibilityRole="button"
      accessibilityLabel={`${item.nickname}, ${item.age}, ${kind}`}
      accessibilityHint={t('deck.card.openHint')}
      onPress={() => router.push(`/spec/${item.user_id}?tab=likes`)}
      testID={`likes.item.${index}`}
    >
      {body}
    </Pressable>
  );
};
