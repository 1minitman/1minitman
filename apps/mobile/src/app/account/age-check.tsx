import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { refusalText } from '@/components/profile/upload-status';
import { useIdUpload } from '@/lib/age-check';
import { useCaptureProtection } from '@/lib/capture-protection';
import { useConfigStore } from '@/lib/config';
import { isAppError, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { limitsFromConfig } from '@/lib/media-upload';
import { useIsOnline } from '@/lib/network';
import { endDateOf, STANDING_KEY, standingCalls } from '@/lib/standing';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * The age check's ID (P-1438; GAP-MOD09-02, rule 19; MOD-09 plan, DD §9 "ID upload prompt"):
 * with an open age-check request and nothing sent, why the app asks and by when, what happens to
 * the ID, and "Take a photo" or "Choose a photo" (an `evidence` upload, then
 * `POST /v1/me/age-check`). Sent: "we're checking". Passed, failed or expired: one line each;
 * after a failure or expiry the way on is Help, with no new upload unless the server opens a new
 * request. No screenshots (an ID document). Evidence uploads switched off in config: not offered.
 * Coordinator rulings (2 Jan 2027): the ID's handling (`lib/age-check.ts`), default layout with no
 * board. Copy: placeholders (GAP-MOD09-104).
 */
export default function AgeCheck() {
  useCaptureProtection('age-check');
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const locale = usePreferencesStore((state) => state.locale);
  const standing = useQuery({ queryKey: STANDING_KEY, queryFn: standingCalls.read });
  const config = useConfigStore((state) => state.config);
  const limits = config ? limitsFromConfig(config.config) : null;
  const evidenceOpen = limits?.mimeTypes.evidence !== undefined;
  const id = useIdUpload(
    async () => limits,
    () => void queryClient.invalidateQueries({ queryKey: STANDING_KEY }),
  );

  const check = standing.data?.age_check ?? null;
  const body = () => {
    if (!standing.data) {
      return standing.error ? (
        <View className="gap-3">
          <ErrorText testID="ageCheck.loadError">
            {errorText(t, toAppError(standing.error))}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            onPress={() => void standing.refetch()}
            testID="ageCheck.retry"
          />
        </View>
      ) : (
        <Skeleton className="h-32 w-full rounded" />
      );
    }
    if (id.state?.phase === 'sent' || (check?.status === 'open' && check.submitted_at)) {
      return <Text testID="ageCheck.sent">{t('ageCheck.sent')}</Text>;
    }
    if (!check || check.status !== 'open') {
      const key =
        check?.status === 'passed'
          ? 'ageCheck.passed'
          : check?.status === 'failed'
            ? 'ageCheck.failed'
            : 'ageCheck.expired';
      return <Text testID={`ageCheck.${check?.status ?? 'none'}`}>{t(key)}</Text>;
    }
    const state = id.state;
    const failure =
      state?.phase === 'refused'
        ? refusalText(t, state.refusal)
        : state?.phase === 'failed'
          ? errorText(t, state.error)
          : state?.phase === 'submitFailed'
            ? isAppError(state.error) && state.error.reason === 'media_not_ready'
              ? t('ageCheck.notReady')
              : errorText(t, toAppError(state.error))
            : null;
    return (
      <View className="gap-4">
        <Text>{t('ageCheck.why')}</Text>
        {check.due_at ? (
          <Text testID="ageCheck.due">
            {fillMessage(t('ageCheck.due'), { date: endDateOf(check.due_at, locale) })}
          </Text>
        ) : null}
        <Text variant="body-sm" muted testID="ageCheck.handling">
          {t('ageCheck.handling')}
        </Text>
        {!evidenceOpen ? (
          <Text muted testID="ageCheck.unavailable">
            {t('ageCheck.unavailable')}
          </Text>
        ) : id.busy ? (
          <View className="gap-2">
            <Text testID="ageCheck.sending">{t('ageCheck.sending')}</Text>
            <Button
              label={t('ageCheck.cancel')}
              variant="ghost"
              onPress={id.cancel}
              testID="ageCheck.cancel"
            />
          </View>
        ) : (
          <View className="gap-2">
            <Button
              label={t('ageCheck.camera')}
              onPress={() => void id.start('camera')}
              disabled={!online}
              testID="ageCheck.camera"
            />
            <Button
              label={t('ageCheck.library')}
              variant="secondary"
              onPress={() => void id.start('library')}
              disabled={!online}
              testID="ageCheck.library"
            />
          </View>
        )}
        {failure ? <ErrorText testID="ageCheck.error">{failure}</ErrorText> : null}
        {!online ? (
          <Text variant="body-sm" muted testID="ageCheck.offline">
            {t('error.no_connection')}
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.ageCheck">
      <View className="px-4">
        <AuthHeader title={t('ageCheck.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">{body()}</ScrollView>
    </SafeAreaView>
  );
}
