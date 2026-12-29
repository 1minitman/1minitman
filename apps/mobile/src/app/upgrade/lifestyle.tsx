import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { FlowError } from '@/components/upgrade/flow-error';
import { ProfileQuestion } from '@/components/upgrade/profile-question';
import {
  ANSWERS_KEY,
  changedSets,
  enrichCalls,
  PROFILE_SETS_KEY,
  toggleAnswer,
  type ProfileSet,
} from '@/lib/enrich';
import { toAppError } from '@/lib/errors';
import { filterCalls } from '@/lib/filters';
import { fillMessage } from '@/lib/format';
import { errorText, firstFieldErrorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { profileCalls } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, settingsCalls, type Me } from '@/lib/settings';
import { useUpgradeFlow } from '@/lib/upgrade-flow';

const LANGUAGES_KEY = ['options', 'languages'] as const;
/** The contract's ceiling on spoken languages (`ProfilePatch.languages`). */
const SPOKEN_MAX = 6;

/**
 * P1 Lifestyle (MOD-04-MOB-04, P-0924; [INV P1]): the languages the member speaks (at most 6,
 * in the order chosen, `PATCH /v1/me/profile` with `If-Match`), then each profile question
 * (`GET /v1/me/profile-sets`, P-0925; GAP-MOD04-53) with the member's saved answers
 * (`GET /v1/me/answers`), each with "prefer not to say". Saving sends only the questions changed
 * (`PUT /v1/me/answers` replaces the sets it names). Answering a premium-only question records the
 * Premium flow's lifestyle step (P-0877). Faith and genotype are asked only once their consent is
 * given on its own privacy screen; P1 has no consent tick (coordinator, 23 Dec 2026). While the
 * answers cannot be read there is a retry and nothing to save over. In a flow Continue goes to
 * the next step; from PM1, back.
 */
export default function Lifestyle() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const flow = useUpgradeFlow('lifestyle');
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const sets = useQuery({ queryKey: PROFILE_SETS_KEY, queryFn: enrichCalls.profileSets });
  const answers = useQuery({ queryKey: ANSWERS_KEY, queryFn: enrichCalls.answers });
  const languages = useQuery({ queryKey: LANGUAGES_KEY, queryFn: filterCalls.languages });
  const [edits, setEdits] = useState<Record<string, string[]>>({});
  const [spoken, setSpoken] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const profile = me.data?.profile ?? null;
  const loadError = me.error ?? sets.error ?? answers.error;
  if (!profile || !sets.data || !answers.data) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.P1">
        <AuthHeader onBack={() => router.back()} title={t('p1.title')} />
        {loadError ? (
          <View className="gap-3">
            <ErrorText testID="p1.loadError">{errorText(t, toAppError(loadError))}</ErrorText>
            <Button
              label={t('common.retry')}
              variant="secondary"
              testID="p1.retry"
              onPress={() => {
                void me.refetch();
                void sets.refetch();
                void answers.refetch();
              }}
            />
          </View>
        ) : (
          <View className="mt-4 gap-3" testID="p1.loading">
            <Skeleton className="h-14 w-full rounded" />
            <Skeleton className="h-28 w-full rounded" />
          </View>
        )}
      </SafeAreaView>
    );
  }

  const saved = answers.data.answers;
  const chosenOf = (set: ProfileSet) => edits[set.key] ?? saved[set.key] ?? [];
  const changed = changedSets(saved, edits);
  const speaking = spoken ?? profile.languages;
  const languagesChanged =
    spoken !== null &&
    (spoken.length !== profile.languages.length ||
      spoken.some((code, index) => profile.languages[index] !== code));
  const dirty = Object.keys(changed).length > 0 || languagesChanged;

  const save = async () => {
    if (saving || stale || !online) return;
    if (!dirty) {
      await flow.goOn();
      return;
    }
    setSaving(true);
    setFailure(null);
    try {
      if (languagesChanged) {
        const next = await profileCalls.updateProfile(profile.version, { languages: speaking });
        queryClient.setQueryData<Me>(ME_KEY, (now) => (now ? { ...now, profile: next } : now));
        setSpoken(null);
      }
      if (Object.keys(changed).length > 0) {
        queryClient.setQueryData(ANSWERS_KEY, await enrichCalls.saveAnswers(changed));
        setEdits({});
      }
      void queryClient.invalidateQueries({ queryKey: ME_KEY });
      await flow.goOn();
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'precondition_failed') setStale(true);
      // A 422 on an answer says what is wrong with it (P-1012, X2).
      else setFailure(firstFieldErrorText(t, error, t('p1.title')) ?? errorText(t, error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.P1">
      <ScrollView contentContainerClassName="grow gap-5 px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t('p1.title')} />
        {stale ? (
          <View className="gap-2" testID="p1.stale">
            <ErrorText testID="p1.stale.message">{t('error.precondition_failed')}</ErrorText>
            <Button
              label={t('pm3.reload')}
              variant="secondary"
              testID="p1.reload"
              onPress={() => {
                setStale(false);
                setSpoken(null);
                void me.refetch();
              }}
            />
          </View>
        ) : null}
        {failure ? <ErrorText testID="p1.error">{failure}</ErrorText> : null}

        <View className="gap-2">
          <Text variant="label" muted accessibilityRole="header">
            {t('p1.languages')}
          </Text>
          <Text variant="caption" muted testID="p1.languages.count">
            {fillMessage(t('p1.languages.count'), { count: speaking.length, max: SPOKEN_MAX })}
          </Text>
          {languages.data ? (
            <View className="flex-row flex-wrap gap-2">
              {languages.data.map((language) => {
                const on = speaking.includes(language.code);
                const full = !on && speaking.length >= SPOKEN_MAX;
                return (
                  <Pressable
                    key={language.code}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on, disabled: full }}
                    accessibilityLanguage={language.code}
                    disabled={full}
                    onPress={() =>
                      setSpoken(
                        on
                          ? speaking.filter((code) => code !== language.code)
                          : [...speaking, language.code],
                      )
                    }
                    className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                    testID={`p1.language.${language.code}`}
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
              testID="p1.languages.retry"
            />
          ) : (
            <Skeleton className="h-11 w-full rounded" />
          )}
        </View>

        {sets.data.map((set) => (
          <ProfileQuestion
            key={set.key}
            set={set}
            chosen={chosenOf(set)}
            onOption={(option, quiet) =>
              setEdits({ ...edits, [set.key]: toggleAnswer(set, chosenOf(set), option, quiet) })
            }
          />
        ))}

        <FlowError failed={flow.failed} retry={flow.retry} />
        <Button
          label={t(flow.inFlow ? 'upgrade.step.continue' : 'upgrade.step.save')}
          testID="p1.save"
          disabled={saving || stale || !online || (!dirty && !flow.inFlow)}
          onPress={() => void save()}
        />
        {online ? null : (
          <Text variant="body-sm" muted testID="p1.offline">
            {t('pm1.offline')}
          </Text>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
