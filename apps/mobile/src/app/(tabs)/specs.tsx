import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, View, useWindowDimensions, type Text as NativeText } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MeButton } from '@/components/discovery/me-button';
import { SpecCardView } from '@/components/discovery/spec-card';
import { ErrorText } from '@/components/feedback';
import { FirstRunCoach } from '@/components/set-up/first-run-coach';
import { RestrictedBanner } from '@/components/standing/restricted-banner';
import {
  deckKey,
  discoveryCalls,
  OFFERED_TABS,
  react,
  type Deck,
  type OfferedTab,
  type ReactionKind,
  type SpecCard,
  nextDeckPhotos,
} from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { useDeckStore } from '@/stores/deck';
import { LARGE_TEXT_SCALE } from '@/lib/text-scale';
import { useMenuStore } from '@/stores/menu';
import { StatusChip } from '@/components/status/status-chip';
import { UndoToast } from '@/components/undo-toast';
import { useFocusOnMount } from '@/lib/a11y-focus';
import { useDataSaver } from '@/lib/data-saver';
import { prefetchPhotos } from '@/lib/image-cache';
import { useLoadState } from '@/lib/load-state';
import { UpsellButton } from '@/components/upsell/upsell-button';

/** Fetch the next page when this many cards are left (10 are served a page, rule 13). */
const PREFETCH_AT = 3;

/** P-1249: the bar's top margin (`mt-3`). */
const BAR_GAP = 12;

type Notice = { kind: 'undo'; card: SpecCard; until: string } | { kind: 'queued' };

/**
 * D1 My Specs (MOD-07-MOB-01, P-0676). For you and International: Nearby and New are not offered
 * until their rules exist (GAP-MOD07-32, GAP-MOD07-33). One card at a time from
 * `GET /v1/discovery/deck`, the next page fetched before the last card. The reaction bar's
 * buttons are named for the member ("Like Amaka"), and a swipe does the same; the card also
 * carries them as accessibility actions. A Pass can be undone until `undo_until`. Offline, a
 * reaction is kept in the outbox under its client id and sent once the connection is back
 * (exactly once: the server's replay check). States: loading, the empty deck (ES1, with the
 * filters it names), the scarcity card, International opening soon, the daily cap (AS6, by
 * role), a locked tab, an error. The cap and a locked tab offer the refusal's upsell (D15 with its
 * plan, P-1436); B0's has no button until B0 exists. A match opens D5 (P-0677). A next page that fails is asked for again
 * with the next reaction; with no card left it shows the error with Try again, not ES1.
 */
export default function SpecsScreen() {
  // P-1076: the screen's title takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const router = useRouter();
  const online = useIsOnline();
  const tap = useHaptic('selection');
  const showMenu = useMenuStore((state) => state.show);
  // Reacted to or hidden from D4: no longer in the deck (P-0678).
  const gone = useDeckStore((state) => state.gone);
  // GD6's "Explore international specs" opens on the international tab (P-0915).
  const asked = useLocalSearchParams<{ tab?: string }>().tab;
  const [tab, setTab] = useState<OfferedTab>(
    asked === 'international' ? 'international' : 'for_you',
  );
  // D1 is usually mounted already under GD6, so a later `?tab=` is followed too (adjusted while
  // rendering, React's pattern for state that follows a prop), and the param is then cleared so the
  // same request can come again after the member has changed tab.
  const [followed, setFollowed] = useState(asked);
  if (asked !== followed) {
    setFollowed(asked);
    if (asked === 'international') setTab('international');
  }
  useEffect(() => {
    if (asked !== undefined) router.setParams({ tab: undefined });
  }, [asked, router]);
  const deck = useQuery({ queryKey: deckKey(tab), queryFn: () => discoveryCalls.deck(tab) });
  // The queue is derived: the page read, the pages fetched after it, less what was reacted to.
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [more, setMore] = useState<{ base: Deck; cards: SpecCard[]; cursor: string | null } | null>(
    null,
  );
  const [notice, setNotice] = useState<Notice | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // The cap applies to the page it was met on: a fresh page (tomorrow, another tab) clears it.
  const [cappedOn, setCappedOn] = useState<Deck | null>(null);
  // P-1436: the cap's refusal names its upsell (D15 Premium for a verified Free member, B0 below).
  const [cappedUpsell, setCappedUpsell] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // P-1249: the room the deck body has, and the reaction bar's height (both measured).
  const [deckRoom, setDeckRoom] = useState<number | null>(null);
  const [barHeight, setBarHeight] = useState<number | null>(null);
  // The reaction buttons stack from this text scale up (the largest settings cut "Pass" short).
  const stackBar = useWindowDimensions().fontScale >= LARGE_TEXT_SCALE;
  const fetching = useRef<string | null>(null);
  // The cursor whose page failed: retried by the next reaction, or by Try again when no card is left.
  const [pageFailed, setPageFailed] = useState<string | null>(null);

  const base = deck.data ?? null;
  const extra = more && more.base === base ? more : null;
  const queue = (base ? [...base.cards, ...(extra?.cards ?? [])] : []).filter(
    (item) => !removed.has(item.user_id) && !gone.has(item.user_id),
  );
  const cursor = extra ? extra.cursor : (base?.next_cursor ?? null);
  const capped = cappedOn !== null && cappedOn === base;

  // The next page, fetched before the last card is shown (once per cursor).
  useEffect(() => {
    if (
      !base ||
      queue.length > PREFETCH_AT ||
      cursor === null ||
      fetching.current === cursor ||
      pageFailed === cursor
    ) {
      return;
    }
    fetching.current = cursor;
    discoveryCalls
      .deck(tab, cursor)
      .then((page) =>
        setMore((previous) => ({
          base,
          cards: [...(previous && previous.base === base ? previous.cards : []), ...page.cards],
          cursor: page.next_cursor,
        })),
      )
      .catch(() => {
        fetching.current = null;
        setPageFailed(cursor);
      });
  }, [base, queue.length, cursor, tab, pageFailed]);

  // P-1250 (TRX-1024): the last card gone and no page after it. The page read said nothing of
  // being empty (it had cards), so the deck is read once more: ES1 then shows the server's own
  // reason and filters ("seen everyone today"), never a guess ("no one matches").
  const { refetch } = deck;
  const exhausted =
    base !== null && base.cards.length > 0 && queue.length === 0 && cursor === null && !pageFailed;
  // Once per run-out, not per page: a page read back holding only cards this screen hides (a
  // reaction still in the outbox, someone dealt with from D4) is a new page, and must not read
  // again in a loop (reviewer, #1210). It is armed again only once the queue has cards.
  const reread = useRef(false);
  useEffect(() => {
    if (queue.length > 0) {
      reread.current = false;
      return;
    }
    if (!exhausted || reread.current) return;
    reread.current = true;
    void refetch();
  }, [queue.length, exhausted, refetch]);
  const rereading = exhausted && deck.isFetching;

  // The Undo toast goes when its window closes (the shared UndoToast, P-0754).
  const clearNotice = useCallback(() => setNotice(null), []);

  const card = queue[0] ?? null;
  // P-1104 (survey P-1097 item 3a; STD-03 section 9.2 Deck): the next cards' photos are fetched
  // to the disk cache while this one shows, so a swipe does not wait on the network for them.
  // P-1186 (TRX-960): with data saver on, nothing is fetched ahead; each card loads its own photo.
  const dataSaver = useDataSaver();
  const upcoming = dataSaver ? '' : nextDeckPhotos(queue).join('\n');
  useEffect(() => {
    if (upcoming) prefetchPhotos(upcoming.split('\n'));
  }, [upcoming]);

  const onReact = async (kind: ReactionKind) => {
    if (!card || busy) return;
    tap();
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await react(card, kind, tab);
      setRemoved((now) => new Set(now).add(card.user_id));
      setPageFailed(null);
      if (!outcome.sent) {
        setNotice(outcome.queued ? { kind: 'queued' } : null);
        if (!outcome.queued) setFailure(t('deck.notSaved'));
      } else if (outcome.result.match) {
        setNotice(null);
        router.push(`/match/${outcome.result.match.id}`);
      } else if (kind === 'pass' && outcome.result.undo_until) {
        setNotice({ kind: 'undo', card, until: outcome.result.undo_until });
      } else {
        setNotice(null);
      }
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'quota_exhausted') {
        setCappedOn(base);
        setCappedUpsell(error.upsell);
      } else {
        // P-1013 (TRX-789) M14: a person who is gone (404) or blocked (403 `blocked`) can never be
        // reacted to; their card leaves the deck so it is not stuck on it.
        if (error.status === 404 || error.reason === 'blocked') {
          setRemoved((now) => new Set(now).add(card.user_id));
        }
        setFailure(errorText(t, error));
      }
    } finally {
      setBusy(false);
    }
  };

  const undo = async (passed: SpecCard) => {
    setNotice(null);
    try {
      await discoveryCalls.undo(passed.user_id);
      setRemoved((now) => {
        const next = new Set(now);
        next.delete(passed.user_id);
        return next;
      });
      // P-1250: the deck was read again after its last card (ES1), so the card is not in the
      // page held: the server's deck, after the undo, has it back.
      if (
        ![...(base?.cards ?? []), ...(extra?.cards ?? [])].some((c) => c.user_id === passed.user_id)
      ) {
        void refetch();
      }
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    }
  };

  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const deckLoad = useLoadState(deck);
  const error = deckLoad.error;
  const quota = deck.data?.quota;

  const body = () => {
    if (deckLoad.waiting || rereading) {
      return (
        <View className="gap-3" testID="deck.loading">
          <Skeleton className="aspect-[3/4] w-full rounded" />
          <Skeleton className="h-12 w-full rounded" />
        </View>
      );
    }
    if (capped || error?.reason === 'quota_exhausted') {
      return (
        <View className="gap-2" testID="deck.capped">
          <Text variant="h3">{t('deck.capped.title')}</Text>
          <Text muted>{t('deck.capped.body')}</Text>
          {/* P-1436: the refusal's upsell (D15 with its plan; none for B0 until it exists). */}
          <UpsellButton
            upsell={error?.reason === 'quota_exhausted' ? error.upsell : cappedUpsell}
            variant="primary"
            testID="deck.capped.upsell"
          />
          <Button
            label={t('deck.capped.likes')}
            variant="secondary"
            testID="deck.capped.likes"
            onPress={() => router.push('/likes')}
          />
        </View>
      );
    }
    if (error?.reason === 'entitlement') {
      return (
        <View className="gap-2" testID="deck.locked">
          <Text variant="h3">{t(`deck.locked.${tab}`)}</Text>
          <UpsellButton upsell={error.upsell} testID="deck.locked.upsell" />
        </View>
      );
    }
    if (error) {
      return (
        <View className="gap-3">
          <ErrorText testID="deck.error">{errorText(t, error)}</ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="deck.retry"
            onPress={deckLoad.retry}
          />
        </View>
      );
    }
    if (card) {
      // P-1249 (TRX-1023): the card takes what is left above the reaction bar, measured, so the
      // bar never sits under the tab bar on a small screen (`cardPhotoHeight`).
      const cardRoom =
        deckRoom !== null && barHeight !== null ? deckRoom - barHeight - BAR_GAP : undefined;
      return (
        <View
          className="flex-1"
          onLayout={(event) => setDeckRoom(event.nativeEvent.layout.height)}
          testID="deck.room"
        >
          {/* The bar is pinned under the card's box: at the largest text sizes, where even the
              least photo and the name rows do not fit, the card is cut, never the bar. */}
          <View className="shrink overflow-hidden" testID="deck.cardBox">
            <SpecCardView
              card={card}
              position={1}
              count={queue.length}
              disabled={busy}
              onReact={(kind) => void onReact(kind)}
              onOpen={() => router.push(`/spec/${card.user_id}?tab=${tab}`)}
              maxHeight={cardRoom}
            />
          </View>
          {/* At large text sizes the three buttons go one per row, so no label is cut short
              (1MM-STD-03 section 7.1: rows wrap). */}
          <View
            className={stackBar ? 'mt-3 gap-2' : 'mt-3 flex-row gap-2'}
            onLayout={(event) => setBarHeight(event.nativeEvent.layout.height)}
            testID="deck.reactions"
          >
            {(['pass', 'somewhat', 'like'] as const).map((kind) => (
              <View key={kind} className={stackBar ? undefined : 'flex-1'}>
                <Button
                  label={t(`deck.button.${kind}`)}
                  accessibilityLabel={fillMessage(t(`deck.react.${kind}`), { name: card.nickname })}
                  variant={kind === 'like' ? 'primary' : 'secondary'}
                  testID={`deck.react.${kind}`}
                  disabled={busy}
                  onPress={() => void onReact(kind)}
                />
              </View>
            ))}
          </View>
        </View>
      );
    }
    if (pageFailed !== null) {
      return (
        <View className="gap-3" testID="deck.pageFailed">
          <ErrorText testID="deck.pageFailed.message">
            {t(online === false ? 'deck.offline' : 'deck.pageFailed')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="deck.pageRetry"
            onPress={() => setPageFailed(null)}
          />
        </View>
      );
    }
    const data = deck.data;
    if (data?.opening_soon) {
      return (
        <View className="gap-2" testID="deck.openingSoon">
          <Text variant="h3">{t('deck.openingSoon.title')}</Text>
          <Text muted>
            {fillMessage(t('deck.openingSoon.waiting'), {
              count: data.opening_soon.waitlist_count,
            })}
          </Text>
        </View>
      );
    }
    if (data?.scarcity) {
      const { scarcity } = data;
      // The city by name (P-0730, GAP-MOD07-43).
      const city = scarcity.city_name;
      return (
        <View className="gap-2" testID="deck.scarcity">
          <Text variant="h3" testID="deck.scarcity.left">
            {fillMessage(t('deck.scarcity.left'), {
              count: scarcity.specs_left,
            })}
          </Text>
          <Text muted testID="deck.scarcity.joined">
            {fillMessage(t('deck.scarcity.joined'), { count: scarcity.joined_this_week, city })}
          </Text>
          {/* D1·F pre-set to the suggested distance (P-0732, GAP-MOD07-44). */}
          {scarcity.suggested_distance_km ? (
            <Button
              label={fillMessage(t('deck.scarcity.widen'), { km: scarcity.suggested_distance_km })}
              variant="secondary"
              testID="deck.scarcity.widen"
              onPress={() =>
                router.push({
                  pathname: '/filters',
                  params: { distance: String(scarcity.suggested_distance_km) },
                })
              }
            />
          ) : null}
        </View>
      );
    }
    const empty = data?.empty;
    return (
      <View className="gap-2" testID="deck.empty">
        <Text variant="h3">{t(`deck.empty.${empty?.reason ?? 'no_candidates'}`)}</Text>
        {empty ? (
          <Text muted testID="deck.empty.filters">
            {fillMessage(t('deck.empty.filters'), {
              km: empty.filters.max_distance_km,
              min: empty.filters.age_min,
              max: empty.filters.age_max,
            })}
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D1">
      <RestrictedBanner />
      <View className="flex-1 px-4">
        {/* P-1076 (1MM-STD-03 section 7.1: rows wrap): at the largest text size the controls go
            to a second line instead of off the screen. */}
        <View
          className="flex-row flex-wrap items-center justify-between gap-x-2 pt-2"
          testID="specs.header"
        >
          <Text ref={titleRef} variant="h2" accessibilityRole="header">
            {t('deck.title')}
          </Text>
          <StatusChip />
          {/* D1·F (P-0732). */}
          <Button
            label={t('filters.open')}
            variant="ghost"
            testID="specs.filters"
            onPress={() => {
              tap();
              router.push('/filters');
            }}
          />
          {/* P-1191: the header photo, nickname, plan and verified mark; it opens the menu (D3). */}
          <MeButton
            onPress={() => {
              tap();
              showMenu();
            }}
          />
        </View>
        <View className="mt-2 flex-row gap-2" accessibilityRole="tablist" testID="deck.tabs">
          {OFFERED_TABS.map((name) => (
            <Pressable
              key={name}
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === name }}
              onPress={() => setTab(name)}
              className={`min-h-11 justify-center rounded px-3 ${tab === name ? 'bg-inverse-bg' : 'border border-border-strong'}`}
              testID={`deck.tab.${name}`}
            >
              <Text className={tab === name ? 'text-inverse-fg' : 'text-fg'}>
                {t(`deck.tab.${name}`)}
              </Text>
            </Pressable>
          ))}
        </View>
        {quota && quota.limit !== null ? (
          <Text variant="body-sm" muted className="mt-2" testID="deck.counter">
            {fillMessage(t('deck.counter'), { used: quota.used, limit: quota.limit })}
          </Text>
        ) : null}
        {online === false ? (
          <Text variant="body-sm" muted className="mt-1" testID="deck.offline">
            {t('deck.offline')}
          </Text>
        ) : null}
        {failure ? (
          <View className="mt-2">
            <ErrorText testID="deck.failure">{failure}</ErrorText>
          </View>
        ) : null}
        <View className="mt-3 flex-1">{body()}</View>
      </View>
      {notice?.kind === 'undo' ? (
        <View className="border-t border-border px-4 py-3">
          <UndoToast
            message={t('deck.notice.undo')}
            undoLabel={t('deck.undo')}
            until={notice.until}
            onUndo={() => void undo(notice.card)}
            onExpire={clearNotice}
            testID="deck.notice.undo"
          />
        </View>
      ) : notice ? (
        <View
          className="flex-row items-center justify-between gap-3 border-t border-border px-4 py-3"
          testID={`deck.notice.${notice.kind}`}
        >
          <Text className="shrink" accessibilityLiveRegion="polite">
            {t(`deck.notice.${notice.kind}`)}
          </Text>
        </View>
      ) : null}
      {/* C8: the first-run coach over My Specs, once (MOD-03-MOB-05). */}
      <FirstRunCoach />
    </SafeAreaView>
  );
}
