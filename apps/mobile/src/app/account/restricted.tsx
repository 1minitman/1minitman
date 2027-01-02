import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { AppealForm, APPEAL_END_KEY, type AppealEnd } from '@/components/standing/appeal-form';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { canAppealNow, STANDING_KEY, standingCalls, type Appeal } from '@/lib/standing';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { WarningList } from '@/components/standing/warning-list';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * AS1, account under review (MOD-05-MOB-01, P-0715; plan §3.2 and §7). Stages: under review →
 * your side sent (an appeal exists) → cleared (no live restriction; credited days shown). What is
 * limited lists the restriction's scope. "Tell us your side · optional" takes 1–1500 characters
 * (the contract's maximum; the board's 600 is superseded, GAP-MOD05-05). The H2 link waits for
 * MOD-13. Offline, the last answer shows and nothing can be sent. P-1437 (GAP-MOD09-03): the
 * member's warnings, each with its appeal (`WarningList`); with warnings but no live restriction,
 * AS1 is "A warning on your account" and shows no review stage.
 */
export default function Restricted() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  const standing = useQuery({ queryKey: STANDING_KEY, queryFn: standingCalls.read });
  const [sent, setSent] = useState<Appeal | null>(null);
  // P-1028 (TRX-804) M12: the API said the appeal is over; the status is read again.
  const [ended, setEnded] = useState<AppealEnd | null>(null);
  // The appeal deadline is judged against when the screen opened (a pure render).
  const [openedAt] = useState(() => Date.now());

  const data = standing.data;
  const restriction = data?.restriction?.kind === 'restricted' ? data.restriction : null;
  const appeal = sent ?? data?.appeal ?? null;
  const stage = !data ? null : !restriction ? 'cleared' : appeal ? 'sent' : 'review';
  const warnings = data?.warnings ?? [];
  // Warnings but no live restriction: the screen is about the warnings, not a review.
  const warningOnly = data !== undefined && !restriction && warnings.length > 0;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.AS1">
      <AuthHeader
        title={t(warningOnly ? 'as1.title.warning' : 'as1.title')}
        onBack={() => router.back()}
      />
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-4 px-4 pb-8">
          {!data ? (
            standing.error ? (
              <View className="mt-4 gap-3">
                <ErrorText testID="as1.error">{errorText(t, toAppError(standing.error))}</ErrorText>
                <Button
                  label={t('common.retry')}
                  variant="secondary"
                  onPress={() => void standing.refetch()}
                  testID="as1.retry"
                />
              </View>
            ) : (
              <View className="mt-4 gap-2" testID="as1.loading">
                <Skeleton className="h-6 w-1/2 rounded" />
                <Skeleton className="h-24 w-full rounded" />
              </View>
            )
          ) : (
            <>
              {warningOnly ? null : (
                <Text variant="label" className="mt-4" testID="as1.stage">
                  {t(`as1.stage.${stage!}` as MessageKey)}
                </Text>
              )}
              {warningOnly ? null : stage === 'cleared' ? (
                <View className="gap-2">
                  <Text testID="as1.cleared">{t('as1.cleared.body')}</Text>
                  {data.credited_days > 0 ? (
                    <Text testID="as1.credit">
                      {fillMessage(t('as1.cleared.creditDays'), { days: data.credited_days })}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <>
                  {restriction && restriction.scope.length > 0 ? (
                    <View className="gap-1" testID="as1.limited">
                      <Text variant="title">{t('as1.limited')}</Text>
                      {restriction.scope.map((scope) => (
                        <Text key={scope} testID={`as1.scope.${scope}`}>
                          {`• ${t(`as1.scope.${scope}` as MessageKey)}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  {appeal ? (
                    <Text testID="as1.sent">
                      {fillMessage(t('as1.side.sentWithin'), {
                        ref: appeal.public_ref,
                        hours: data.appeal_reply_hours,
                      })}
                    </Text>
                  ) : ended ? (
                    <Text muted testID="as1.side.ended">
                      {t(APPEAL_END_KEY[ended])}
                    </Text>
                  ) : restriction && canAppealNow(data, openedAt) ? (
                    <AppealForm
                      title={t('as1.side.title')}
                      sendLabel={t('as1.side.send')}
                      disabled={online === false}
                      send={(text, key) => standingCalls.appeal(restriction.id, text, key)}
                      onSent={(made) => {
                        setSent(made);
                        void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
                      }}
                      onEnded={(end) => {
                        setEnded(end);
                        void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
                      }}
                      testID="as1.side"
                    />
                  ) : null}
                </>
              )}
              {data.age_check?.status === 'open' && !data.age_check.submitted_at ? (
                // P-1438: the age check's ID, while one is asked for and none is sent.
                <Button
                  label={t('ageCheck.row')}
                  variant="secondary"
                  onPress={() => router.push('/account/age-check')}
                  testID="as1.ageCheck"
                />
              ) : null}
              <View className={warningOnly ? 'mt-4' : ''}>
                <WarningList
                  warnings={warnings}
                  locale={locale}
                  replyHours={data.appeal_reply_hours}
                  online={online !== false}
                  openedAt={openedAt}
                />
              </View>
            </>
          )}
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
