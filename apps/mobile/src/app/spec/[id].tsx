import { Button, Skeleton, Text, useReduceMotion } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useState, type ComponentRef } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type Text as NativeText,
} from 'react-native';
import { LARGE_TEXT_SCALE } from '@/lib/text-scale';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { SpecClip } from '@/components/discovery/spec-clip';
import { SpecPrompts } from '@/components/discovery/spec-prompts';
import { ErrorText } from '@/components/feedback';
import {
  discoveryCalls,
  REACTION_SURFACES,
  react,
  type ReactionSurface,
  type ReactionKind,
} from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { perWeek } from '@/lib/requests';
import { wasBlockedHere } from '@/lib/safety';
import { useDeckStore } from '@/stores/deck';
import { handOffSheet } from '@/lib/safety';
import { RemoteImage } from '@/components/remote-image';
import { useFocusOnMount, useSheetFocus } from '@/lib/a11y-focus';
import { photoCacheKey, photoUri } from '@/lib/photo';
import { useLoadState } from '@/lib/load-state';
import { useDataSaver } from '@/lib/data-saver';

/**
 * D4 a spec profile (MOD-07-MOB-05, P-0678), opened from a D1 card. What `GET /v1/specs/{id}`
 * returns for the viewer's role, and nothing else (rule 18): a photo pager ("Photo 2 of 4"),
 * nickname and age, the verified mark, intention, the distance band as the API words it, bio,
 * the clip (tap to play, never by itself; P-0861), the prompt answers (text, or a voice answer to
 * play; P-0860), interests and shared specs. The reaction bar reacts from here (on the tab the card came from)
 * and goes back to the deck without the card; a match opens D5. The actions sheet has Hide (the
 * member is not told, rule 22), then Block (H4) and Report (H3), MOD-09's screens (P-0750), each
 * opened with this surface (`spec_profile`) and the nickname. With Gold (`direct_specs.per_week`)
 * it starts with "Send a Direct Spec" (D11, P-0815); without it the row is not offered
 * (GAP-MOD07-37).
 * Without the Black Badge the API answers 403: the copy says to verify, with no button while
 * B0 is not built (GAP-MOD07-37). A profile that is not available (404) says so.
 */
/** Photos either side of the one shown that are loaded too (P-1103): at most three at once. */
export const PHOTO_WINDOW = 1;

export default function SpecProfileScreen() {
  // P-1077 (1MM-STD-03 section 7.3): with reduced motion the sheet fades in, never slides.
  const reduceMotion = useReduceMotion();
  // P-1076: the screen's title takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const { width, fontScale } = useWindowDimensions();
  const stackBar = fontScale >= LARGE_TEXT_SCALE;
  const params = useLocalSearchParams<{ id: string; tab?: string }>();
  // The surface the member came from: a deck tab, or D7 Likes (P-0698).
  const tab: ReactionSurface = REACTION_SURFACES.includes(params.tab as ReactionSurface)
    ? (params.tab as ReactionSurface)
    : 'for_you';
  const done = useDeckStore((state) => state.done);
  const spec = useQuery({
    queryKey: ['discovery', 'spec', params.id],
    queryFn: () => discoveryCalls.spec(params.id),
  });
  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const specLoad = useLoadState(spec);
  // Blocked from H4 (P-0981): once the sheet closes, back to the deck without the card, never the
  // "not available" state the profile's read now answers.
  useFocusEffect(
    useCallback(() => {
      if (!wasBlockedHere(params.id)) return;
      done(params.id);
      router.back();
    }, [params.id, done, router]),
  );
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const canDirectSpec = perWeek(entitlements.data?.entitlements) !== null;
  const [photo, setPhoto] = useState(0);
  // P-1186 (TRX-960; STD-03 section 9.1): with data saver on, only the first photo loads by itself;
  // each other one loads when tapped, and nothing is loaded ahead.
  const dataSaver = useDataSaver();
  const [tapped, setTapped] = useState<ReadonlySet<number>>(() => new Set());
  const [actions, setActions] = useState(false);
  // P-1076: the sheet's first action takes focus when it opens; More gets it back when it closes.
  const [sheetTitleRef, sheetOpenerRef] = useSheetFocus<
    ComponentRef<typeof Pressable>,
    ComponentRef<typeof Pressable>
  >(actions);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const onReact = async (kind: ReactionKind) => {
    if (busy || !spec.data) return;
    tap();
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await react(spec.data, kind, tab);
      done(spec.data.user_id);
      if (outcome.sent && outcome.result.match) router.replace(`/match/${outcome.result.match.id}`);
      else router.back();
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };

  const hide = async () => {
    if (!spec.data) return;
    setActions(false);
    try {
      await discoveryCalls.hide(spec.data.user_id);
      done(spec.data.user_id);
      router.back();
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    }
  };

  if (!spec.data) {
    const error = specLoad.error;
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.D4">
        <AuthHeader onBack={() => router.back()} title="" />
        {error === null ? (
          <View className="mt-3 gap-3" testID="spec.loading">
            <Skeleton className="aspect-[3/4] w-full rounded" />
          </View>
        ) : (
          <View className="mt-3 gap-2" testID="spec.unavailable">
            <Text variant="h3">
              {error.reason === 'entitlement'
                ? t('spec.verifyToSee')
                : error.reason === 'not_found'
                  ? t('spec.notFound')
                  : errorText(t, error)}
            </Text>
          </View>
        )}
      </SafeAreaView>
    );
  }

  const profile = spec.data;
  // P-1104: each photo at the card size, cached by its media id, else its own URL.
  const photos = profile.photo_urls.map((url, index) => {
    const sized = profile.photo_variants_list?.[index];
    return {
      url: photoUri(url, sized, 'card') ?? url,
      cacheKey: photoCacheKey(sized?.media_id, sized, 'card'),
    };
  });
  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D4">
      {/* P-1295 (TRX-1069): the header's title area takes only the room left, so More (Hide,
          Block, Report) is always on screen; it was pushed past the right edge (AuthHeader's
          title grows to the full row). */}
      <View className="flex-row items-center justify-between px-4" testID="spec.header">
        <View className="min-w-0 flex-1">
          <AuthHeader onBack={() => router.back()} title="" />
        </View>
        <View className="shrink-0" testID="spec.moreBox">
          <Button
            ref={sheetOpenerRef}
            label={t('spec.more')}
            accessibilityLabel={fillMessage(t('chat.optionsFor'), { name: profile.nickname })}
            variant="ghost"
            testID="spec.more"
            onPress={() => setActions(true)}
          />
        </View>
      </View>
      <ScrollView contentContainerClassName="pb-6">
        {photos.length > 0 ? (
          <View>
            <ScrollView
              horizontal
              pagingEnabled
              showsHorizontalScrollIndicator={false}
              onMomentumScrollEnd={(event) =>
                setPhoto(Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width)))
              }
              testID="spec.photos"
            >
              {photos.map(({ url, cacheKey }, index) => {
                const label = fillMessage(t('spec.photo.label'), {
                  position: index + 1,
                  count: photos.length,
                  name: profile.nickname,
                });
                const size = { width, height: (width * 4) / 3 };
                // P-1103 (survey P-1097 item 3d; STD-03 section 9.2 Memory): only the photo shown
                // and its neighbours are loaded and decoded; the rest keep their place, empty.
                const load = dataSaver
                  ? index === 0 || tapped.has(index)
                  : Math.abs(index - photo) <= PHOTO_WINDOW;
                if (!load && dataSaver) {
                  return (
                    <Pressable
                      key={url}
                      accessibilityRole="button"
                      accessibilityLabel={`${label}, ${t('chat.image.tapToLoad')}`}
                      onPress={() => setTapped((now) => new Set(now).add(index))}
                      className="items-center justify-center bg-border"
                      style={size}
                      testID={`spec.photo.${index}.load`}
                    >
                      <Text variant="caption">{t('chat.image.tapToLoad')}</Text>
                    </Pressable>
                  );
                }
                return load ? (
                  <RemoteImage
                    key={url}
                    uri={url}
                    {...(cacheKey ? { cacheKey } : {})}
                    accessibilityLabel={label}
                    style={size}
                    testID={`spec.photo.${index}`}
                  />
                ) : (
                  <View
                    key={url}
                    accessible
                    accessibilityLabel={label}
                    className="bg-border"
                    style={size}
                    testID={`spec.photo.${index}.later`}
                  />
                );
              })}
            </ScrollView>
            {photos.length > 1 ? (
              <Text variant="caption" muted className="px-4 pt-1" testID="spec.photoCount">
                {fillMessage(t('spec.photo'), { position: photo + 1, count: photos.length })}
              </Text>
            ) : null}
          </View>
        ) : null}
        <View className="gap-2 px-4 pt-3">
          <View className="flex-row items-center gap-2">
            <Text ref={titleRef} variant="h2" accessibilityRole="header">
              {`${profile.nickname}, ${profile.age}`}
            </Text>
            {profile.is_verified ? (
              <Text
                className="text-fg-2"
                accessibilityLabel={t('deck.card.verified')}
                testID="spec.verified"
              >
                {t('deck.card.verifiedMark')}
              </Text>
            ) : null}
          </View>
          {profile.distance_band ? (
            <Text muted testID="spec.distance">
              {profile.distance_band}
            </Text>
          ) : null}
          {profile.intention ? (
            <Text testID="spec.intention">{t(`auth.setUp.intention.${profile.intention}`)}</Text>
          ) : null}
          {profile.bio ? <Text testID="spec.bio">{profile.bio}</Text> : null}
          {profile.clip ? (
            <SpecClip clip={profile.clip} name={profile.nickname} held={dataSaver} />
          ) : null}
          <SpecPrompts
            prompts={profile.prompts}
            onReply={
              canDirectSpec
                ? (prompt) =>
                    router.push({
                      pathname: '/direct-spec/[userId]',
                      params: { userId: profile.user_id, promptAnswerId: prompt.id },
                    })
                : undefined
            }
          />
          <Chips label={t('spec.shared')} items={profile.shared_specs} testID="spec.shared" />
          <Chips label={t('spec.interests')} items={profile.interests} testID="spec.interests" />
          {failure ? <ErrorText testID="spec.failure">{failure}</ErrorText> : null}
        </View>
      </ScrollView>
      {/* P-1296 (TRX-1070): a button never breaks a word ("Somewh / at" on a 390 pt phone at the
          ordinary size). Each takes at least its label's width and the row wraps when they do not
          fit; from LARGE_TEXT_SCALE they stack one per row, as on D1 (P-1249). */}
      <View
        className={
          stackBar
            ? 'gap-2 border-t border-border px-4 py-3'
            : 'flex-row flex-wrap gap-2 border-t border-border px-4 py-3'
        }
        testID="spec.reactions"
      >
        {(['pass', 'somewhat', 'like'] as const).map((kind) => (
          <View key={kind} className={stackBar ? undefined : 'grow'}>
            <Button
              label={t(`deck.button.${kind}`)}
              accessibilityLabel={fillMessage(t(`deck.react.${kind}`), { name: profile.nickname })}
              variant={kind === 'like' ? 'primary' : 'secondary'}
              testID={`spec.react.${kind}`}
              disabled={busy}
              onPress={() => void onReact(kind)}
            />
          </View>
        ))}
      </View>
      {actions ? (
        <Modal
          transparent
          animationType={reduceMotion ? 'fade' : 'slide'}
          visible
          onRequestClose={() => setActions(false)}
        >
          <Pressable
            className="flex-1 bg-black/40"
            accessibilityRole="button"
            accessibilityLabel={t('pm2.close')}
            onPress={() => setActions(false)}
            testID="spec.actions.backdrop"
          />
          <View className="gap-2 rounded-t-lg bg-bg px-4 pb-8 pt-4" testID="spec.actions">
            {canDirectSpec ? (
              <Button
                label={fillMessage(t('spec.directSpec'), { name: profile.nickname })}
                testID="spec.directSpec"
                onPress={() => {
                  setActions(false);
                  router.push(`/direct-spec/${profile.user_id}`);
                }}
              />
            ) : null}
            <Button
              label={fillMessage(t('spec.hide'), { name: profile.nickname })}
              variant="secondary"
              testID="spec.hide"
              onPress={() => void hide()}
            />
            <Text variant="caption" muted>
              {t('spec.hideNote')}
            </Text>
            <Button
              ref={sheetTitleRef}
              label={fillMessage(t('spec.block'), { name: profile.nickname })}
              variant="secondary"
              testID="spec.block"
              onPress={() => {
                setActions(false);
                handOffSheet(profile.user_id, { name: profile.nickname });
                router.push({
                  pathname: '/block/[userId]',
                  params: { userId: profile.user_id, surface: 'spec_profile' },
                });
              }}
            />
            <Button
              label={fillMessage(t('spec.report'), { name: profile.nickname })}
              variant="secondary"
              testID="spec.report"
              onPress={() => {
                setActions(false);
                handOffSheet(profile.user_id, { name: profile.nickname });
                router.push({
                  pathname: '/report/[userId]',
                  params: { userId: profile.user_id, context: 'spec_profile' },
                });
              }}
            />
            <Button
              label={t('pm2.close')}
              variant="ghost"
              testID="spec.actions.close"
              onPress={() => setActions(false)}
            />
          </View>
        </Modal>
      ) : null}
    </SafeAreaView>
  );
}

const Chips = ({
  label,
  items,
  testID,
}: {
  label: string;
  items: readonly string[];
  testID: string;
}) =>
  items.length === 0 ? null : (
    <View className="mt-2 gap-1.5" testID={testID}>
      <Text variant="label" className="text-fg-2">
        {label}
      </Text>
      <View className="flex-row flex-wrap gap-1.5">
        {items.map((item) => (
          <Text key={item} variant="caption" className="rounded-sm border border-border px-1.5">
            {item}
          </Text>
        ))}
      </View>
    </View>
  );
