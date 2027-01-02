import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { session } from '@/lib/auth/session';
import { daysLeft, deletionCalls } from '@/lib/deletion';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import { endDateOf } from '@/lib/standing';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';

/**
 * AS5 "Your account is set to be deleted" (MOD-16-MOB-03, P-1433; plan §3 AS5 and §7, rule 17):
 * reached before home on any sign-in while the account is `deletion_pending`. The days left and
 * the date come from `deletion_scheduled_for` on `GET /v1/me`. Keep (`DELETE /v1/me/deletion`)
 * restores the account's previous status and the app starts again from A0; "No, continue
 * deleting" signs out. The two are equal-weight buttons. A deletion the console set answers 409
 * `deletion_state` (GAP-MOD16-34 is open), so AS5 says so and leaves only signing out. Coordinator
 * ruling: default layout, no board. Copy: placeholders (GAP-MOD16-70).
 */
export default function DeletionPending() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  const status = useSessionStore((state) => state.member?.status);
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cantKeep, setCantKeep] = useState(false);
  // Read once when AS5 opens: the days left do not tick while it is shown.
  const [openedAt] = useState(() => Date.now());

  // Once the status is no longer pending (Keep, or read again), the app starts again from A0.
  useEffect(() => {
    if (status !== undefined && status !== 'deletion_pending') router.replace('/');
  }, [status, router]);

  const keep = async () => {
    setBusy(true);
    setError(null);
    try {
      await deletionCalls.keep();
      await queryClient.invalidateQueries({ queryKey: ME_KEY });
      await session.rereadMember();
    } catch (thrown) {
      const failure = toAppError(thrown);
      if (failure.reason === 'deletion_state') setCantKeep(true);
      else setError(errorText(t, failure));
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    setBusy(true);
    await session.signOut();
    router.replace('/');
  };

  const scheduledFor = me.data?.deletion_scheduled_for ?? null;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.AS5">
      <View className="flex-1 justify-center gap-4 px-4">
        <Text variant="h2" accessibilityRole="header" testID="as5.title">
          {t('deletion.as5.title')}
        </Text>
        {scheduledFor ? (
          <>
            <Text testID="as5.daysLeft">
              {fillMessage(t('deletion.as5.daysLeft'), {
                days: daysLeft(scheduledFor, openedAt),
              })}
            </Text>
            <Text muted testID="as5.date">
              {fillMessage(t('deletion.as5.dateLine'), { date: endDateOf(scheduledFor, locale) })}
            </Text>
          </>
        ) : me.isPending ? (
          <Skeleton className="h-16 w-full rounded" />
        ) : me.error ? (
          <ErrorText testID="as5.loadError">{errorText(t, toAppError(me.error))}</ErrorText>
        ) : null}
        {cantKeep ? (
          <ErrorText testID="as5.cantKeep">{t('deletion.as5.cantKeep')}</ErrorText>
        ) : null}
        {error ? <ErrorText testID="as5.error">{error}</ErrorText> : null}
        {!online ? (
          <Text variant="body-sm" muted testID="as5.offline">
            {t('error.no_connection')}
          </Text>
        ) : null}
      </View>
      <View className="gap-3 px-4 pb-6">
        {cantKeep ? null : (
          <Button
            label={t('deletion.as5.keep')}
            variant="secondary"
            onPress={() => void keep()}
            disabled={busy || !online}
            testID="as5.keep"
          />
        )}
        <Button
          label={t('deletion.as5.continue')}
          variant="secondary"
          onPress={() => void signOut()}
          disabled={busy}
          testID="as5.continue"
        />
      </View>
    </SafeAreaView>
  );
}
