import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import {
  BILLING_KEY,
  BILLING_WEB_APP_KEY,
  TRIAL_KEY,
  billingCalls,
  canCancel,
  longDate,
  manageUrl,
  trialStage,
} from '@/lib/billing';
import { useConfig } from '@/lib/config';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * Plan & billing, the minimal hub (P-0899; coordinator, 23 Dec 2026) until BL1 (P-0908) replaces
 * it: the plan and when it renews or ends, then the rows the API backs: Billing history (BL2), the
 * trial (BL7) when it can be offered or is running, "Payment didn't go through" (BL5) in grace,
 * "Your plan is changing" (BL4) once cancelled or switching down, and Cancel plan (BL3) while it can
 * be. From D17's Plan row.
 */
export default function BillingHub() {
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  const trial = useQuery({ queryKey: TRIAL_KEY, queryFn: billingCalls.trial });
  const webApp = useConfig(BILLING_WEB_APP_KEY, z.url().nullable(), null);
  const go = (route: string) => () => router.push(route as Href);

  const body = () => {
    if (billing.isPending) return <Skeleton className="h-24 w-full rounded" />;
    if (!billing.data) {
      return (
        <View className="gap-2">
          <ErrorText testID="billing.error">
            {messageOr(t, messageKeyFor(toAppError(billing.error)), 'error.internal')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="billing.retry"
            onPress={() => void billing.refetch()}
          />
        </View>
      );
    }
    const data = billing.data;
    const subscription = data.subscription;
    const ending = subscription?.cancel_at_period_end || subscription?.scheduled_plan;
    const stage = trialStage(trial.data, trial.dataUpdatedAt);
    return (
      <View className="gap-3">
        <View className="gap-1" testID="billing.plan">
          <Text variant="h2">{t(`plan.${data.plan}`)}</Text>
          {subscription ? (
            <Text muted testID="billing.renewal">
              {fillMessage(t(ending ? 'billing.endsOn' : 'billing.renewsOn'), {
                date: longDate(subscription.current_period_end, locale),
              })}
            </Text>
          ) : null}
        </View>
        <Button
          label={t('billing.history.title')}
          variant="secondary"
          testID="billing.history"
          onPress={go('/billing/history')}
        />
        {stage ? (
          <Button
            label={t('billing.trial.title')}
            variant="secondary"
            testID="billing.trial"
            onPress={go('/billing/trial')}
          />
        ) : null}
        {data.banner === 'grace' ? (
          <Button
            label={t('billing.grace.row')}
            variant="secondary"
            testID="billing.grace"
            onPress={go('/billing/grace')}
          />
        ) : null}
        {data.banner === 'cancelled_ends_soon' || data.banner === 'switching_down' ? (
          <Button
            label={t('billing.changed.row')}
            variant="secondary"
            testID="billing.changed"
            onPress={go('/billing/changed')}
          />
        ) : null}
        {canCancel(subscription) && manageUrl(data, webApp) ? (
          <Button
            label={t('billing.cancel.row')}
            variant="ghost"
            testID="billing.cancel"
            onPress={go('/billing/cancel')}
          />
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.billing">
      <View className="px-4">
        <AuthHeader title={t('billing.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">{body()}</ScrollView>
    </SafeAreaView>
  );
}
