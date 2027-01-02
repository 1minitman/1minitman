import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, Switch, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { Stepper } from '@/components/filters/stepper';
import { toAppError } from '@/lib/errors';
import {
  AGE_MAX,
  AGE_MIN,
  clamp,
  countWording,
  DISTANCE_MAX,
  DISTANCE_MIN,
  draftProblem,
  filterCalls,
  PREFERENCES_KEY,
  useLiveCount,
  type DiscoveryCount,
  type Preferences,
} from '@/lib/filters';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { planUpsell } from '@/lib/upsell';

const SHOW_ME = ['women', 'men', 'both'] as const;
const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const;
/** One press of a stepper. */
const DISTANCE_STEP = 5;

/**
 * D1·F Filters (MOD-07-MOB-03, P-0732, TRX-510; plan §7). A sheet over D1 with the member's saved
 * preferences (`GET /v1/me/preferences`): distance, age from and to, show me, intentions (at least
 * one), verified only and active this week. Every other field of the document (options,
 * deal-breakers, languages, the open-to flags) is sent back as read. A live count of the draft
 * (`POST /v1/discovery/count`, debounced) words the pool as approximate: "about N", "999+",
 * "fewer than 5" (the privacy floor) or none, and says when it is counted before deal-breakers; a
 * failed or limited count keeps its last number, marked out of date. Save replaces the document
 * (`PUT`) and the deck is read again; Reset goes back to what is saved. International needs
 * `discovery.international` (Gold): locked without it, with "Get Gold" to D15 (P-1436). Online only for Save. The scarcity card's "Widen" opens it with `distance` set.
 */
export default function Filters() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const params = useLocalSearchParams<{ distance?: string }>();
  const saved = useQuery({ queryKey: PREFERENCES_KEY, queryFn: filterCalls.read });
  const entitlements = useQuery({
    queryKey: ENTITLEMENTS_KEY,
    queryFn: profileCalls.entitlements,
  });
  const [edits, setEdits] = useState<Partial<Preferences>>(() => {
    const preset = Number(params.distance);
    return Number.isFinite(preset) && preset > 0
      ? { max_distance_km: clamp(preset, DISTANCE_MIN, DISTANCE_MAX) }
      : {};
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft: Preferences | null = saved.data ? { ...saved.data, ...edits } : null;
  const live = useLiveCount(draft, online);
  const problem = draft ? draftProblem(draft) : null;
  const international = entitlements.data?.entitlements['discovery.international'] === true;

  const edit = (change: Partial<Preferences>) => {
    select();
    setEdits((current) => ({ ...current, ...change }));
  };

  const save = async () => {
    if (!draft || problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const stored = await filterCalls.save(draft);
      queryClient.setQueryData(PREFERENCES_KEY, stored);
      void queryClient.invalidateQueries({ queryKey: ['discovery'] });
      router.back();
    } catch (thrown) {
      setError(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };

  const countLine = (answer: DiscoveryCount | null) => {
    // P-1013 (TRX-789) M9: no number and none coming (the first count failed, was limited, or
    // cannot run offline or for an invalid draft) says so, never "Counting…" for ever. The words
    // are P3's pool meter's (the same count), so no new copy.
    if (!answer && live.state === 'stale') return t('p3.meter.error');
    if (!answer) return t('filters.count.pending');
    const wording = countWording(answer);
    return 'count' in wording
      ? fillMessage(t(wording.key), { count: wording.count })
      : t(wording.key);
  };
  const shown = live.state === 'counted' ? live.answer : live.state === 'idle' ? null : live.last;

  if (!draft) {
    return (
      <SafeAreaView edges={['bottom']} className="flex-1 bg-bg px-4 pt-4" testID="screen.D1F">
        {saved.error ? (
          <View className="gap-2">
            <ErrorText testID="filters.loadError">
              {errorText(t, toAppError(saved.error))}
            </ErrorText>
            <Button
              label={t('common.retry')}
              variant="secondary"
              onPress={() => void saved.refetch()}
              testID="filters.retry"
            />
          </View>
        ) : (
          <View className="gap-3" testID="filters.loading">
            <Skeleton className="h-11 w-full rounded" />
            <Skeleton className="h-11 w-full rounded" />
          </View>
        )}
      </SafeAreaView>
    );
  }

  const toggle = (props: {
    label: string;
    value: boolean;
    onChange: (on: boolean) => void;
    disabled?: boolean;
    note?: string | null;
    testID: string;
  }) => (
    <View className="min-h-touch flex-row items-center gap-3">
      <View className="flex-1">
        <Text>{props.label}</Text>
        {props.note ? (
          <Text variant="caption" muted testID={`${props.testID}.note`}>
            {props.note}
          </Text>
        ) : null}
      </View>
      <Switch
        accessibilityLabel={props.label}
        value={props.value}
        onValueChange={props.onChange}
        disabled={props.disabled}
        testID={props.testID}
      />
    </View>
  );

  return (
    <SafeAreaView edges={['bottom']} className="flex-1 bg-bg" testID="screen.D1F">
      <ScrollView contentContainerClassName="gap-4 px-4 pb-6 pt-4">
        <View className="flex-row items-center justify-between">
          <Text variant="h3" accessibilityRole="header">
            {t('filters.title')}
          </Text>
          <Button
            label={t('filters.reset')}
            variant="ghost"
            onPress={() => setEdits({})}
            disabled={Object.keys(edits).length === 0}
            testID="filters.reset"
          />
        </View>

        <Stepper
          label={t('filters.distance')}
          value={draft.max_distance_km}
          shown={fillMessage(t('filters.km'), { km: draft.max_distance_km })}
          step={DISTANCE_STEP}
          min={DISTANCE_MIN}
          max={DISTANCE_MAX}
          onChange={(value) => edit({ max_distance_km: value })}
          testID="filters.distance"
        />
        <Stepper
          label={t('filters.ageFrom')}
          value={draft.age_min}
          shown={String(draft.age_min)}
          step={1}
          min={AGE_MIN}
          max={AGE_MAX}
          onChange={(value) => edit({ age_min: value })}
          testID="filters.ageMin"
        />
        <Stepper
          label={t('filters.ageTo')}
          value={draft.age_max}
          shown={String(draft.age_max)}
          step={1}
          min={AGE_MIN}
          max={AGE_MAX}
          onChange={(value) => edit({ age_max: value })}
          testID="filters.ageMax"
        />

        <View className="gap-1">
          <Text variant="label" muted>
            {t('filters.showMe')}
          </Text>
          <View accessibilityRole="radiogroup" className="flex-row gap-2">
            {SHOW_ME.map((value) => {
              const on = draft.show_me === value;
              return (
                <Pressable
                  key={value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  onPress={() => (on ? undefined : edit({ show_me: value }))}
                  className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                  testID={`filters.showMe.${value}`}
                >
                  <Text className={on ? 'text-inverse-fg' : 'text-fg'}>
                    {t(`auth.setUp.interest.${value}` as MessageKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View className="gap-1">
          <Text variant="label" muted>
            {t('filters.intentions')}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {INTENTIONS.map((value) => {
              const on = draft.intentions.includes(value);
              return (
                <Pressable
                  key={value}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  onPress={() =>
                    edit({
                      intentions: on
                        ? draft.intentions.filter((other) => other !== value)
                        : [...draft.intentions, value],
                    })
                  }
                  className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                  testID={`filters.intention.${value}`}
                >
                  <Text className={on ? 'text-inverse-fg' : 'text-fg'}>
                    {t(`auth.setUp.intention.${value}` as MessageKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {toggle({
          label: t('filters.verifiedOnly'),
          value: draft.verified_only,
          onChange: (on) => edit({ verified_only: on }),
          testID: 'filters.verifiedOnly',
        })}
        {toggle({
          label: t('filters.activeThisWeek'),
          value: draft.active_this_week,
          onChange: (on) => edit({ active_this_week: on }),
          testID: 'filters.activeThisWeek',
        })}
        {toggle({
          label: t('filters.international'),
          value: international && draft.include_international,
          onChange: (on) => edit({ include_international: on }),
          disabled: !international,
          note: international ? null : t('filters.international.locked'),
          testID: 'filters.international',
        })}
        {/* P-1436: International comes with Gold; the lock offers it (D15, Gold picked). */}
        {entitlements.data && !international ? (
          <UpsellButton upsell={planUpsell('gold')} testID="filters.international.upsell" />
        ) : null}

        {problem ? (
          <ErrorText testID="filters.problem">{t(`filters.problem.${problem}`)}</ErrorText>
        ) : null}
        {!online ? (
          <Text muted testID="filters.offline">
            {t('filters.offline')}
          </Text>
        ) : null}
        <View className="gap-1">
          {/* P-1076: the live region is on the line itself, which says it on iOS too. */}
          <Text accessibilityLiveRegion="polite" testID="filters.count">
            {countLine(shown)}
          </Text>
          {live.state === 'stale' && shown ? (
            <Text variant="caption" muted testID="filters.count.stale">
              {t('filters.count.stale')}
            </Text>
          ) : null}
          {shown?.dealbreakers_applied === false ? (
            <Text variant="caption" muted testID="filters.count.dealbreakers">
              {t('filters.count.dealbreakers')}
            </Text>
          ) : null}
        </View>
        {error ? <ErrorText testID="filters.error">{error}</ErrorText> : null}
        <Button
          label={t('filters.save')}
          onPress={() => void save()}
          disabled={busy || !online || problem !== null}
          testID="filters.save"
        />
      </ScrollView>
    </SafeAreaView>
  );
}
