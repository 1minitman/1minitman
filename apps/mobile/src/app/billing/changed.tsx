import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { BillingReadError } from '@/components/billing/read-error';
import { LapseLink } from '@/components/billing/lapse-link';
import { BILLING_KEY, billingCalls, longDate } from '@/lib/billing';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';
import { useCaptureProtection } from '@/lib/capture-protection';

/**
 * BL4 Your plan is changing (MOD-10-MOB-03, P-0899): cancelled (the plan stays until the period
 * ends) or switching to a lower plan (from `scheduled_change_at`), as `GET /v1/me/billing` says.
 * Choosing what to keep (BL6) comes with MOD-10-MOB-04.
 */
export default function PlanChanged() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  const data = billing.data;
  const subscription = data?.subscription ?? null;

  const body = () => {
    if (billing.isPending) return <Skeleton className="h-24 w-full rounded" />;
    // A failed read is never "Nothing is changing with your plan" (P-1011, M18).
    if (!data) {
      return (
        <BillingReadError
          error={billing.error}
          onRetry={() => void billing.refetch()}
          testID="bl4.error"
        />
      );
    }
    if (data?.banner === 'switching_down' && subscription?.scheduled_plan) {
      return (
        <View className="gap-2" testID="bl4.switching">
          <Text variant="h2" accessibilityRole="header">
            {fillMessage(t('billing.changed.switching'), {
              plan: t(`plan.${subscription.scheduled_plan}`),
            })}
          </Text>
          <Text>
            {fillMessage(t('billing.changed.from'), {
              plan: t(`plan.${subscription.plan}`),
              date: longDate(
                subscription.scheduled_change_at ?? subscription.current_period_end,
                locale,
              ),
            })}
          </Text>
        </View>
      );
    }
    if (data?.banner === 'cancelled_ends_soon' && subscription) {
      return (
        <View className="gap-2" testID="bl4.cancelled">
          <Text variant="h2" accessibilityRole="header">
            {t('billing.changed.cancelled')}
          </Text>
          <Text>
            {fillMessage(t('billing.changed.until'), {
              plan: t(`plan.${subscription.plan}`),
              date: longDate(subscription.current_period_end, locale),
            })}
          </Text>
        </View>
      );
    }
    return (
      <Text muted testID="bl4.none">
        {t('billing.changed.none')}
      </Text>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL4">
      <View className="px-4">
        <AuthHeader title={t('billing.title')} onBack={() => router.back()} />
      </View>
      <View className="gap-4 px-4">
        {body()}
        {/* What to keep, while the plan is ending or stepping down (BL6, P-0934). */}
        <LapseLink testID="bl4.lapse" />
        <Button
          label={t('billing.done')}
          variant="secondary"
          testID="bl4.done"
          onPress={() => router.back()}
        />
      </View>
    </SafeAreaView>
  );
}
