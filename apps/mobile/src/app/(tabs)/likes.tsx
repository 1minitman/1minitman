import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { memo, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, View, type Text as NativeText } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import {
  LIKES_FILTER_ENTITLEMENT,
  LIKES_SUMMARY_KEY,
  likesCalls,
  likesKey,
  useLikesFilterStore,
  type LikeItem,
  type LikesDirection,
} from '@/lib/likes';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { useFlag } from '@/stores/flags';
import { RemoteImage } from '@/components/remote-image';
import { useFocusOnMount } from '@/lib/a11y-focus';
import { photoCacheKey, photoUri } from '@/lib/photo';
import { useLoadState } from '@/lib/load-state';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { planUpsell } from '@/lib/upsell';

const DIRECTIONS: readonly LikesDirection[] = ['received', 'sent'];

/**
 * D7 Likes (MOD-07-MOB-06, P-0679): who liked the member, and whom they liked, as two grids. A
 * received like the member's plan does not show (`blurred`) appears as its blurred image and its
 * kind only: never a name, an age or a sharp photo (rule 19). The paywall's explanation comes with
 * "Get Premium" for a verified member (P-1436); below the Black Badge, B0 has no button yet. "Load more" while there is more. The "new likes"
 * line comes from the summary. ES2 when empty. A like that shows who opens their profile, D4
 * (P-0698); a blurred one opens nothing and carries no id.
 */
export default function LikesScreen() {
  // P-1076: the screen's title takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const [direction, setDirection] = useState<LikesDirection>('received');
  const [more, setMore] = useState<{
    direction: LikesDirection;
    /** The filter the extra pages were read with: another filter starts over. */
    filterKey: string;
    items: LikeItem[];
    cursor: string | null;
  } | null>(null);
  const [moreFailed, setMoreFailed] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const router = useRouter();
  // ES2's way to MF6 (P-0910), only while Spotlight is on.
  const spotlightOn = useFlag('spotlight.enabled');
  // D7F's filter (P-0909) applies to the received likes, for this session.
  const applied = useLikesFilterStore((state) => state.filter);
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const canFilter = entitlements.data?.entitlements[LIKES_FILTER_ENTITLEMENT] === true;
  // Only with the entitlement: a plan that lapsed mid-session reads unfiltered, never refused.
  const filter = direction === 'received' && canFilter ? applied : null;
  const page = useQuery({
    queryKey: likesKey(direction, filter),
    queryFn: () => likesCalls.page(direction, undefined, filter),
  });
  const summary = useQuery({ queryKey: LIKES_SUMMARY_KEY, queryFn: likesCalls.summary });

  const filterKey = likesKey(direction, filter).join('|');
  const extra = more && more.direction === direction && more.filterKey === filterKey ? more : null;
  const items = [...(page.data?.items ?? []), ...(extra?.items ?? [])];
  const cursor = extra ? extra.cursor : (page.data?.next_cursor ?? null);
  const blurred = items.some((item) => item.blurred);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreFailed(null);
    try {
      const next = await likesCalls.page(direction, cursor, filter);
      setMore({
        direction,
        filterKey,
        items: [...(extra?.items ?? []), ...next.items],
        cursor: next.next_cursor,
      });
    } catch (thrown) {
      setMoreFailed(errorText(t, toAppError(thrown)));
    } finally {
      setLoadingMore(false);
    }
  };

  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const pageLoad = useLoadState(page);
  const body = () => {
    if (pageLoad.waiting) {
      return (
        <View className="flex-row flex-wrap gap-3" testID="likes.loading">
          <Skeleton className="aspect-[3/4] w-[47%] rounded" />
          <Skeleton className="aspect-[3/4] w-[47%] rounded" />
        </View>
      );
    }
    if (pageLoad.error) {
      return (
        <View className="gap-3">
          <ErrorText testID="likes.error">{errorText(t, pageLoad.error)}</ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="likes.retry"
            onPress={pageLoad.retry}
          />
        </View>
      );
    }
    if (items.length === 0) {
      return (
        <View className="gap-2" testID="likes.empty">
          <Text variant="h3">{t(`likes.empty.${direction}`)}</Text>
          <Text muted>{t(`likes.empty.${direction}.body`)}</Text>
          {/* ES2 (P-1190): nobody yet, so the member's own profile is the next step. */}
          {direction === 'received' ? (
            <>
              <Button
                label={t('me.edit')}
                variant="secondary"
                testID="likes.empty.editProfile"
                onPress={() => router.push('/profile/edit')}
              />
              <Button
                label={t('pm3.title')}
                variant="ghost"
                testID="likes.empty.about"
                onPress={() => router.push('/profile/about')}
              />
            </>
          ) : null}
          {spotlightOn && direction === 'received' ? (
            <Button
              label={t('spotlight.fromLikes')}
              variant="secondary"
              testID="likes.spotlight"
              onPress={() => router.push('/spotlight')}
            />
          ) : null}
        </View>
      );
    }
    return (
      <>
        {blurred ? (
          <View className="mb-3 gap-2">
            <Text muted testID="likes.blurredNote">
              {t('likes.blurredNote')}
            </Text>
            {/* P-1436: seeing who comes with Premium (`likes.see_who`); below the Black Badge the
                way there is B0, which has no button until it exists. */}
            <UpsellButton
              upsell={entitlements.data?.is_verified ? planUpsell('premium') : 'B0'}
              testID="likes.upsell"
            />
          </View>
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
        <Text ref={titleRef} variant="h2" className="pt-2" accessibilityRole="header">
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
              className={`min-h-11 justify-center rounded px-3 ${direction === name ? 'bg-inverse-bg' : 'border border-border-strong'}`}
              testID={`likes.tab.${name}`}
            >
              <Text className={direction === name ? 'text-inverse-fg' : 'text-fg'}>
                {t(`likes.tab.${name}`)}
              </Text>
            </Pressable>
          ))}
        </View>
        {direction === 'received' ? (
          canFilter ? (
            <View className="mt-3 items-start">
              <Button
                label={t(applied ? 'likesFilter.openActive' : 'likesFilter.open')}
                variant="ghost"
                testID="likes.filter"
                onPress={() => router.push('/likes-filter')}
              />
            </View>
          ) : entitlements.data ? (
            <Text variant="body-sm" muted className="mt-3" testID="likes.filterLocked">
              {t('likesFilter.locked')}
            </Text>
          ) : null
        ) : null}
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
const LikeTileView = ({ item, index }: { item: LikeItem; index: number }) => {
  const t = useTranslate();
  const router = useRouter();
  const kind = t(`likes.kind.${item.kind}`);
  // P-1104: a sharp tile loads the card size (3:4), cached by media id; a blurred one keeps the
  // server's blurred copy, which has no sizes.
  const photo = item.blurred
    ? item.blurred_photo_url
    : photoUri(item.photo_url, item.photo_variants, 'card');
  const cacheKey = item.blurred
    ? undefined
    : photoCacheKey(item.photo_media_id, item.photo_variants, 'card');
  const body = (
    <>
      <View className="aspect-[3/4] w-full bg-border">
        {photo ? (
          <RemoteImage
            uri={photo}
            {...(cacheKey ? { cacheKey } : {})}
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

/** P-1103 (survey P-1097 item 2a): redrawn only when its own props change. */
const LikeTile = memo(LikeTileView);
