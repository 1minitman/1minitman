import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText, useAnnounce } from '@/components/feedback';
import { PreferenceSection } from '@/components/filters/preference-section';
import { Stepper } from '@/components/filters/stepper';
import { useConfig } from '@/lib/config';
import { toAppError } from '@/lib/errors';
import {
  AGE_MAX,
  AGE_MIN,
  countWording,
  DISTANCE_MAX,
  DISTANCE_MIN,
  draftProblem,
  filterCalls,
  PREFERENCE_LANGUAGES_MAX,
  PREFERENCES_KEY,
  POOL_LOW_THRESHOLD_KEY,
  POOL_RELAX_BELOW,
  PoolLowThresholdSchema,
  PREFERENCE_SETS_KEY,
  relaxSuggested,
  SAVED_COUNT_KEY,
  type DiscoveryCount,
  toggleDealbreaker,
  toggleOption,
  type Preferences,
} from '@/lib/filters';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { FlowError } from '@/components/upgrade/flow-error';
import { useUpgradeFlow } from '@/lib/upgrade-flow';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { planUpsell } from '@/lib/upsell';

const LANGUAGES_KEY = ['options', 'languages'] as const;
/** One press of the distance stepper, as on D1·F. */
const DISTANCE_STEP = 5;

/**
 * P3 Partner preferences (MOD-04-MOB-04's P3, P-0778, TRX-553; plan §7), from D17 (and later the
 * Premium flow, P1 → P4, which waits for GAP-MOD04-02's media half). The saved preferences
 * (`GET /v1/me/preferences`) with the age range, the distance and the languages they speak; every
 * other field of the document is sent back as read. "Open to" per section and the deal-breaker
 * switches (P-0780) come from `GET /v1/me/preference-sets` (P-0779; consent-gated sections only
 * with the consent); premium-only sections and deal-breakers need `profile.premium_sections`. The pool
 * meter is the saved count (`GET /v1/discovery/count`), worded as approximate as on D1·F, and
 * suggests relaxing a filter below `preferences.pool_low_threshold` (10 when not set; P-1408). Save replaces the document
 * (`PUT`), then the meter reads again. Online only for Save.
 */
export default function PartnerPreferences() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const saved = useQuery({ queryKey: PREFERENCES_KEY, queryFn: filterCalls.read });
  const languages = useQuery({ queryKey: LANGUAGES_KEY, queryFn: filterCalls.languages });
  const pool = useQuery({ queryKey: SAVED_COUNT_KEY, queryFn: filterCalls.savedCount });
  const relaxBelow = useConfig(POOL_LOW_THRESHOLD_KEY, PoolLowThresholdSchema, POOL_RELAX_BELOW);
  const sets = useQuery({ queryKey: PREFERENCE_SETS_KEY, queryFn: filterCalls.preferenceSets });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  // Premium sections and deal-breakers (TRX-068): shown and switchable only while held.
  const premium = entitlements.data?.entitlements['profile.premium_sections'] === true;
  const [edits, setEdits] = useState<Partial<Preferences>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  // P-1435: in the Premium flow, Save goes on to the next step not done (P4, then the pay step).
  const flow = useUpgradeFlow('preferences');
  useAnnounce(savedNote);

  const draft: Preferences | null = saved.data ? { ...saved.data, ...edits } : null;
  const problem = draft ? draftProblem(draft) : null;
  const changed = Object.keys(edits).length > 0;

  const edit = (change: Partial<Preferences>) => {
    select();
    setSavedNote(null);
    setEdits((current) => ({ ...current, ...change }));
  };

  const save = async () => {
    if (!draft || problem || busy) return;
    if (!changed) {
      await flow.goOn();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const stored = await filterCalls.save(draft);
      queryClient.setQueryData(PREFERENCES_KEY, stored);
      setEdits({});
      setSavedNote(t('p3.saved'));
      void queryClient.invalidateQueries({ queryKey: ['discovery'] });
      if (flow.inFlow) await flow.goOn();
    } catch (thrown) {
      setError(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };

  const meterLine = (answer: DiscoveryCount) => {
    const wording = countWording(answer);
    return 'count' in wording
      ? fillMessage(t(wording.key), { count: wording.count })
      : t(wording.key);
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.P3">
      <View className="px-4">
        <AuthHeader onBack={() => router.back()} title={t('p3.title')} />
      </View>
      {!draft ? (
        <View className="gap-3 px-4">
          {saved.error ? (
            <>
              <ErrorText testID="p3.loadError">{errorText(t, toAppError(saved.error))}</ErrorText>
              <Button
                label={t('common.retry')}
                variant="secondary"
                onPress={() => void saved.refetch()}
                testID="p3.retry"
              />
            </>
          ) : (
            <View className="gap-3" testID="p3.loading">
              <Skeleton className="h-11 w-full rounded" />
              <Skeleton className="h-11 w-full rounded" />
            </View>
          )}
        </View>
      ) : (
        <ScrollView contentContainerClassName="gap-5 px-4 pb-8">
          <View className="gap-1 rounded bg-surface p-3" testID="p3.meter">
            <Text variant="label" muted>
              {t('p3.meter')}
            </Text>
            {pool.data ? (
              <>
                <Text testID="p3.meter.count">{meterLine(pool.data)}</Text>
                {relaxSuggested(pool.data, relaxBelow) ? (
                  <Text variant="caption" muted testID="p3.meter.relax">
                    {t('p3.meter.relax')}
                  </Text>
                ) : null}
                {changed ? (
                  <Text variant="caption" muted testID="p3.meter.unsaved">
                    {t('p3.meter.unsaved')}
                  </Text>
                ) : null}
              </>
            ) : pool.error ? (
              <Text variant="caption" muted testID="p3.meter.error">
                {t('p3.meter.error')}
              </Text>
            ) : (
              <Skeleton className="h-5 w-1/2 rounded" />
            )}
          </View>

          <Stepper
            label={t('filters.ageFrom')}
            value={draft.age_min}
            shown={String(draft.age_min)}
            step={1}
            min={AGE_MIN}
            max={AGE_MAX}
            onChange={(value) => edit({ age_min: value })}
            testID="p3.ageMin"
          />
          <Stepper
            label={t('filters.ageTo')}
            value={draft.age_max}
            shown={String(draft.age_max)}
            step={1}
            min={AGE_MIN}
            max={AGE_MAX}
            onChange={(value) => edit({ age_max: value })}
            testID="p3.ageMax"
          />
          <Stepper
            label={t('filters.distance')}
            value={draft.max_distance_km}
            shown={fillMessage(t('filters.km'), { km: draft.max_distance_km })}
            step={DISTANCE_STEP}
            min={DISTANCE_MIN}
            max={DISTANCE_MAX}
            onChange={(value) => edit({ max_distance_km: value })}
            testID="p3.distance"
          />

          {(sets.data ?? [])
            .filter((set) => premium || !set.premium_only)
            .map((set) => (
              <PreferenceSection
                key={set.key}
                set={set}
                chosen={draft.options[set.key] ?? []}
                dealbreaker={draft.dealbreakers.includes(set.key)}
                premium={premium}
                onOption={(optionKey) => edit(toggleOption(draft, set, optionKey))}
                onDealbreaker={() => edit(toggleDealbreaker(draft, set.key))}
              />
            ))}
          {/* P-1436: deal-breakers and premium sections come with Premium; outside the Premium
              flow (which is already buying it) the lock offers it. B0 has no button yet. */}
          {entitlements.data && !premium && !flow.inFlow ? (
            <UpsellButton
              upsell={entitlements.data.is_verified ? planUpsell('premium') : 'B0'}
              testID="p3.upsell"
            />
          ) : null}
          {sets.error ? (
            <Button
              label={t('common.retry')}
              variant="secondary"
              onPress={() => void sets.refetch()}
              testID="p3.sets.retry"
            />
          ) : null}

          <View className="gap-2">
            <Text variant="label" muted>
              {t('p3.languages')}
            </Text>
            {languages.data ? (
              <View className="flex-row flex-wrap gap-2">
                {languages.data.map((language) => {
                  const on = draft.languages.includes(language.code);
                  const full = !on && draft.languages.length >= PREFERENCE_LANGUAGES_MAX;
                  return (
                    <Pressable
                      key={language.code}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: on, disabled: full }}
                      accessibilityLanguage={language.code}
                      disabled={full}
                      onPress={() =>
                        edit({
                          languages: on
                            ? draft.languages.filter((code) => code !== language.code)
                            : [...draft.languages, language.code],
                        })
                      }
                      className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                      testID={`p3.language.${language.code}`}
                    >
                      <Text className={on ? 'text-inverse-fg' : 'text-fg'}>
                        {language.native_name}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : languages.error ? (
              <Button
                label={t('common.retry')}
                variant="secondary"
                onPress={() => void languages.refetch()}
                testID="p3.languages.retry"
              />
            ) : (
              <Skeleton className="h-11 w-full rounded" />
            )}
          </View>

          {problem ? (
            <ErrorText testID="p3.problem">{t(`filters.problem.${problem}`)}</ErrorText>
          ) : null}
          {!online ? (
            <Text muted testID="p3.offline">
              {t('p3.offline')}
            </Text>
          ) : null}
          {error ? <ErrorText testID="p3.error">{error}</ErrorText> : null}
          {savedNote ? (
            <Text muted testID="p3.savedNote">
              {savedNote}
            </Text>
          ) : null}
          <FlowError failed={flow.failed} retry={flow.retry} />
          <Button
            label={t(flow.inFlow ? 'upgrade.step.continue' : 'p3.save')}
            onPress={() => void save()}
            disabled={busy || !online || (!changed && !flow.inFlow) || problem !== null}
            testID="p3.save"
          />
        </ScrollView>
      )}
    </SafeAreaView>
  );
}
