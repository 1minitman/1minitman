import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, Switch, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { FlowError } from '@/components/upgrade/flow-error';
import { enrichCalls, INDUSTRIES_KEY, matchesQuery } from '@/lib/enrich';
import { toAppError, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { profileCalls, type Profile, type ProfilePatch } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, settingsCalls, type Me } from '@/lib/settings';
import { useUpgradeFlow } from '@/lib/upgrade-flow';

/** The contract's ceilings (`JobTitleSchema`, `EmployerSchema`). */
const FIELD_MAX = 40;

interface Draft {
  jobTitle: string;
  industryId: number | null;
  employer: string;
  showEmployer: boolean;
}
const draftOf = (profile: Profile): Draft => ({
  jobTitle: profile.job_title ?? '',
  industryId: profile.industry_id,
  employer: profile.employer ?? '',
  showEmployer: profile.show_employer,
});
const textOrNull = (value: string) => (value.trim() === '' ? null : value.trim());

/** What the draft changes, as `PATCH /v1/me/profile` takes it; empty when nothing does. */
const careerChange = (profile: Profile, draft: Draft): ProfilePatch => {
  const before = draftOf(profile);
  return {
    ...(textOrNull(draft.jobTitle) !== textOrNull(before.jobTitle)
      ? { job_title: textOrNull(draft.jobTitle) }
      : {}),
    ...(draft.industryId !== before.industryId ? { industry_id: draft.industryId } : {}),
    ...(textOrNull(draft.employer) !== textOrNull(before.employer)
      ? { employer: textOrNull(draft.employer) }
      : {}),
    ...(draft.showEmployer !== before.showEmployer ? { show_employer: draft.showEmployer } : {}),
  };
};

/**
 * P2 Career (MOD-04-MOB-04, P-0924; [INV P2]): the job title and the employer (at most 40 each;
 * contact details in them are refused on the field, 422), the industry from
 * `GET /v1/options/industries` with a search, and whether the employer is shown (off by default).
 * Saved through `PATCH /v1/me/profile` with `If-Match` on the version read; a stale version (412)
 * offers Reload, as PM3 does. Setting a title, an industry or an employer records the Premium
 * flow's career step (P-0877). The fields are taken from every verified member and shown only
 * while Premium is held (TRX-068). In a flow Continue goes to the next step; from PM1, back.
 */
export default function Career() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const flow = useUpgradeFlow('career');
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const industries = useQuery({ queryKey: INDUSTRIES_KEY, queryFn: enrichCalls.industries });
  const profile = me.data?.profile ?? null;
  const [edited, setEdited] = useState<Draft | null>(null);
  const draft = edited ?? (profile ? draftOf(profile) : null);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ job_title?: string; employer?: string }>({});

  if (!profile || !draft) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.P2">
        <AuthHeader onBack={() => router.back()} title={t('p2.title')} />
        {me.error ? (
          <ErrorText testID="p2.loadError">{errorText(t, toAppError(me.error))}</ErrorText>
        ) : (
          <View className="mt-4 gap-3" testID="p2.loading">
            <Skeleton className="h-14 w-full rounded" />
            <Skeleton className="h-28 w-full rounded" />
          </View>
        )}
      </SafeAreaView>
    );
  }

  const change = careerChange(profile, draft);
  const dirty = Object.keys(change).length > 0;
  const labelOf = (key: string) => (t(key as MessageKey) as string | undefined) ?? key;
  const listed = (industries.data ?? [])
    .map((industry) => ({ ...industry, label: labelOf(industry.label_key) }))
    .filter((industry) => query.trim() === '' || matchesQuery(industry.label, query))
    .sort((a, b) => a.label.localeCompare(b.label));

  const edit = (next: Partial<Draft>) => {
    setEdited({ ...draft, ...next });
    setFieldErrors({});
  };

  const fieldMessage = (error: AppError, field: 'job_title' | 'employer', label: string) => {
    const found = error.fields.find((entry) => entry.path === field);
    return found ? fillMessage(t(`error.field.${found.code}` as MessageKey), { label }) : undefined;
  };

  const save = async () => {
    if (saving || stale || !online) return;
    if (!dirty) {
      await flow.goOn();
      return;
    }
    setSaving(true);
    setFailure(null);
    setFieldErrors({});
    try {
      const saved = await profileCalls.updateProfile(profile.version, change);
      queryClient.setQueryData<Me>(ME_KEY, (now) => (now ? { ...now, profile: saved } : now));
      setEdited(null);
      await flow.goOn();
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'precondition_failed') {
        setStale(true);
      } else {
        const jobTitle = fieldMessage(error, 'job_title', t('p2.jobTitle'));
        const employer = fieldMessage(error, 'employer', t('p2.employer'));
        if (jobTitle || employer) setFieldErrors({ job_title: jobTitle, employer });
        else setFailure(errorText(t, error));
      }
    } finally {
      setSaving(false);
    }
  };

  const reload = async () => {
    setStale(false);
    setFailure(null);
    setEdited(null);
    await me.refetch();
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.P2">
      {/* P-1326 (TRX-1100): the employer field sits under the industry list; on iOS it stayed
          under the keyboard. */}
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow gap-4 px-4 pb-8"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} title={t('p2.title')} />
          {stale ? (
            <View className="gap-2" testID="p2.stale">
              <ErrorText testID="p2.stale.message">{t('error.precondition_failed')}</ErrorText>
              <Button
                label={t('pm3.reload')}
                variant="secondary"
                testID="p2.reload"
                onPress={() => void reload()}
              />
            </View>
          ) : null}
          {failure ? <ErrorText testID="p2.error">{failure}</ErrorText> : null}
          <TextField
            label={t('p2.jobTitle')}
            value={draft.jobTitle}
            onChangeText={(value) => edit({ jobTitle: value })}
            editable={!saving}
            maxLength={FIELD_MAX}
            error={fieldErrors.job_title ?? null}
            testID="p2.jobTitle"
          />
          <View className="gap-2">
            <Text className="font-title">{t('p2.industry')}</Text>
            <TextField
              label={fillMessage(t('p2.industry.search'), { total: industries.data?.length ?? 0 })}
              value={query}
              onChangeText={setQuery}
              autoCorrect={false}
              testID="p2.industry.search"
            />
            {industries.error ? (
              <ErrorText testID="p2.industry.error">
                {errorText(t, toAppError(industries.error))}
              </ErrorText>
            ) : null}
            <View accessibilityRole="radiogroup" className="gap-1">
              {listed.map((industry) => {
                const on = draft.industryId === industry.id;
                return (
                  <Pressable
                    key={industry.id}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    accessibilityLabel={industry.label}
                    onPress={() => edit({ industryId: on ? null : industry.id })}
                    className="min-h-11 flex-row items-center gap-3 rounded border border-border-strong px-3"
                    testID={`p2.industry.${industry.slug}`}
                  >
                    <Text>{on ? '◉' : '○'}</Text>
                    <Text className="flex-1">{industry.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <TextField
            label={t('p2.employer')}
            value={draft.employer}
            onChangeText={(value) => edit({ employer: value })}
            editable={!saving}
            maxLength={FIELD_MAX}
            error={fieldErrors.employer ?? null}
            testID="p2.employer"
          />
          <View className="min-h-11 flex-row items-center gap-3">
            <Text className="flex-1">{t('p2.showEmployer')}</Text>
            <Switch
              value={draft.showEmployer}
              onValueChange={(on) => edit({ showEmployer: on })}
              accessibilityLabel={t('p2.showEmployer')}
              testID="p2.showEmployer"
            />
          </View>
          <FlowError failed={flow.failed} retry={flow.retry} />
          <Button
            label={t(flow.inFlow ? 'upgrade.step.continue' : 'upgrade.step.save')}
            testID="p2.save"
            disabled={saving || stale || !online || (!dirty && !flow.inFlow)}
            onPress={() => void save()}
          />
          {online ? null : (
            <Text variant="body-sm" muted testID="p2.offline">
              {t('pm1.offline')}
            </Text>
          )}
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
