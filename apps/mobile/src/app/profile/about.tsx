import { BioSchema, INTENTIONS } from '@1minitman/contracts';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { ChoiceCards } from '@/components/set-up/choice-cards';
import { useRuleCheck, type RuleRefusal } from '@/lib/abuse-rule-pack';
import { toAppError, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { dayOf, profileCalls, type Profile, type ProfilePatch } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, settingsCalls, type Me } from '@/lib/settings';
import { charCount, NICKNAME_MAX } from '@/lib/sign-up/rules';
import { usePreferencesStore } from '@/stores/preferences';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';

/** The contract's bio ceiling (`BioSchema`, 300). */
const BIO_MAX = BioSchema.maxLength ?? 300;
type Intention = Profile['intention'];
interface Draft {
  nickname: string;
  bio: string;
  intention: Intention;
}
const draftOf = (profile: Profile): Draft => ({
  nickname: profile.nickname,
  bio: profile.bio ?? '',
  intention: profile.intention,
});

/**
 * PM3 Bio, nickname and intention (MOD-04-MOB-01c, P-0665). The bio (at most 300) and the
 * intention save through `PATCH /v1/me/profile` with `If-Match` on the version read; the nickname
 * through MOD-03's `PUT /v1/me/nickname` (ruling R12), read-only with its next change date while
 * the cooldown runs. A contact detail in the bio is shown on the field (422); a stale version
 * (412) offers Reload, which reads the profile again and starts over. Saved, it goes back to PM1.
 * A changed nickname or bio that the client rule pack refuses says so on the field as it is typed,
 * in the API's words, and cannot be saved (GAP-MOD09-12, P-1194); the API checks it again anyway.
 */
export default function AboutYou() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const profile = me.data?.profile ?? null;
  // Untouched, the form is the profile read; the first edit takes a copy (and a reload drops it).
  const [edited, setDraft] = useState<Draft | null>(null);
  const draft = edited ?? (profile ? draftOf(profile) : null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof Draft, string>>>({});
  const checkNickname = useRuleCheck('nickname');
  const checkBio = useRuleCheck('bio');

  if (!profile || !draft) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.PM3">
        <AuthHeader onBack={() => router.back()} title={t('pm3.title')} />
        {me.error ? (
          <View className="mt-3">
            <ErrorText testID="pm3.error">{errorText(t, toAppError(me.error))}</ErrorText>
          </View>
        ) : (
          <View className="mt-4 gap-3" testID="pm3.loading">
            <Skeleton className="h-14 w-full rounded" />
            <Skeleton className="h-28 w-full rounded" />
          </View>
        )}
      </SafeAreaView>
    );
  }

  // The API names the next change date only while the cooldown runs (null once it may change).
  const cooldown = profile.nickname_next_change_at !== null;
  const original = draftOf(profile);
  const change: ProfilePatch = {
    ...(draft.bio !== original.bio ? { bio: draft.bio.trim() === '' ? null : draft.bio } : {}),
    ...(draft.intention !== original.intention ? { intention: draft.intention } : {}),
  };
  const nicknameChanged = !cooldown && draft.nickname.trim() !== original.nickname;
  const dirty = Object.keys(change).length > 0 || nicknameChanged;
  const tooLong = charCount(draft.bio) > BIO_MAX || charCount(draft.nickname) > NICKNAME_MAX;
  // What the API would refuse, said before saving: only a field that is being changed.
  const nicknameRefusal = nicknameChanged ? checkNickname(draft.nickname.trim()) : null;
  const bioRefusal = 'bio' in change ? checkBio(draft.bio) : null;
  const refused = nicknameRefusal !== null || bioRefusal !== null;
  const refusalText = (code: RuleRefusal | null, label: string) =>
    code ? fillMessage(t(`error.field.${code}`), { label }) : null;

  const edit = (field: keyof Draft, value: string) => {
    setDraft({ ...draft, [field]: value });
    setFieldErrors({ ...fieldErrors, [field]: undefined });
  };

  const fieldMessage = (error: AppError, field: keyof Draft, label: string) => {
    const found = error.fields.find((entry) => entry.path === field);
    return found ? fillMessage(t(`error.field.${found.code}`), { label }) : null;
  };

  const save = async () => {
    if (saving || !dirty || tooLong || refused) return;
    setSaving(true);
    setFailure(null);
    setFieldErrors({});
    try {
      if (Object.keys(change).length > 0) {
        const saved = await profileCalls.updateProfile(profile.version, change);
        queryClient.setQueryData<Me>(ME_KEY, (now) => (now ? { ...now, profile: saved } : now));
      }
      if (nicknameChanged) await profileCalls.setNickname(draft.nickname.trim());
      await queryClient.invalidateQueries({ queryKey: ME_KEY });
      router.back();
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'precondition_failed') {
        setStale(true);
      } else if (error.reason === 'cooldown' && error.until) {
        // The nickname changed elsewhere since this was read (P-1012, X3): its next change date
        // is said on the field, and the profile is read again so the field shows the cooldown.
        setFieldErrors({
          nickname: fillMessage(t('pm1.nickname.next'), { date: dayOf(error.until, locale) }),
        });
        void queryClient.invalidateQueries({ queryKey: ME_KEY });
      } else {
        const bio = fieldMessage(error, 'bio', t('pm3.bio.name'));
        const nickname = fieldMessage(error, 'nickname', t('pm3.nickname.name'));
        if (bio || nickname)
          setFieldErrors({ bio: bio ?? undefined, nickname: nickname ?? undefined });
        else setFailure(errorText(t, error));
      }
    } finally {
      setSaving(false);
    }
  };

  const reload = async () => {
    setStale(false);
    setFailure(null);
    setFieldErrors({});
    setDraft(null);
    await me.refetch();
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.PM3">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-8"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} title={t('pm3.title')} />

          {stale ? (
            <View className="mt-3 gap-2" testID="pm3.stale">
              <ErrorText testID="pm3.stale.message">{t('error.precondition_failed')}</ErrorText>
              <Button
                label={t('pm3.reload')}
                variant="secondary"
                testID="pm3.reload"
                onPress={() => void reload()}
              />
            </View>
          ) : null}
          {failure ? (
            <View className="mt-3">
              <ErrorText testID="pm3.error">{failure}</ErrorText>
            </View>
          ) : null}

          <View className="mt-4 gap-4">
            <TextField
              label={t('pm3.nickname')}
              value={draft.nickname}
              onChangeText={(value) => edit('nickname', value)}
              editable={!cooldown && !saving}
              maxLength={NICKNAME_MAX}
              autoCapitalize="none"
              autoCorrect={false}
              hint={
                cooldown
                  ? fillMessage(t('pm1.nickname.next'), {
                      date: dayOf(profile.nickname_next_change_at!, locale),
                    })
                  : t('pm3.nickname.hint')
              }
              error={fieldErrors.nickname ?? refusalText(nicknameRefusal, t('pm3.nickname.name'))}
              testID="pm3.nickname"
            />
            <TextField
              label={t('pm3.bio')}
              value={draft.bio}
              onChangeText={(value) => edit('bio', value)}
              editable={!saving}
              multiline
              hint={fillMessage(t('pm3.bio.count'), { count: charCount(draft.bio), max: BIO_MAX })}
              error={
                fieldErrors.bio ??
                refusalText(bioRefusal, t('pm3.bio.name')) ??
                (charCount(draft.bio) > BIO_MAX
                  ? fillMessage(t('error.field.too_long'), { label: t('pm3.bio'), max: BIO_MAX })
                  : null)
              }
              testID="pm3.bio"
            />
            <ChoiceCards<Intention>
              legend={t('pm1.intention')}
              choices={INTENTIONS.map((intention) => ({
                value: intention,
                label: t(`auth.setUp.intention.${intention}`),
                hint: t(`auth.setUp.intention.${intention}.hint`),
                testID: `pm3.intention.${intention}`,
              }))}
              value={draft.intention}
              onChange={(intention) => edit('intention', intention)}
              testID="pm3.intention"
            />
          </View>

          <View className="mt-6">
            <Button
              label={t(saving ? 'pm3.saving' : 'pm3.save')}
              testID="pm3.save"
              disabled={!dirty || saving || tooLong || refused || stale || online === false}
              onPress={() => void save()}
            />
            {online === false ? (
              <Text variant="body-sm" muted className="mt-2" testID="pm3.offline">
                {t('pm1.offline')}
              </Text>
            ) : null}
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
