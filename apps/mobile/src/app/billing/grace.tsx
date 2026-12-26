import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { Linking, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { AuthHeader } from '@/components/auth/auth-header';
import { BillingReadError } from '@/components/billing/read-error';
import { LapseLink } from '@/components/billing/lapse-link';
import {
  BILLING_KEY,
  GRACE_DAYS_DEFAULT,
  billingCalls,
  graceDay,
  graceStage,
  isStoreBilled,
  longDate,
  manageUrl,
  storeNameKey,
  usePurchaseLinkOut,
} from '@/lib/billing';
import { useConfig } from '@/lib/config';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { useRefetchOnFocus } from '@/lib/intros';
import { usePreferencesStore } from '@/stores/preferences';
import { useCaptureProtection } from '@/lib/capture-protection';

/**
 * BL5 Payment didn't go through (MOD-10-MOB-03, P-0899): a failed renewal keeps the plan for
 * `billing.grace_days` (7 seeded) until `grace_ends_at`; the title follows the day (the board's
 * 1, 4 and 6). The fix happens where the plan is billed: "Update payment in {store}" opens the
 * store's page, and a web plan's "Update card and retry" the billing web app (hidden while its
 * address is not set). Coming back, the plan is read again.
 */
export default function Grace() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  useRefetchOnFocus(billing.refetch);
  const graceDays = useConfig(
    'billing.grace_days',
    z.number().int().min(1).max(60),
    GRACE_DAYS_DEFAULT,
  );
  // P-1110: the web link only while the link-out is allowed (store-billed plans keep the store's).
  const webApp = usePurchaseLinkOut();
  const subscription = billing.data?.subscription ?? null;
  const stage = graceStage(graceDay(subscription, graceDays, billing.dataUpdatedAt));
  const url = manageUrl(billing.data, webApp);

  const body = () => {
    if (billing.isPending) return <Skeleton className="h-24 w-full rounded" />;
    // A failed read is never "Your payments are up to date" (P-1011, M18).
    if (!billing.data) {
      return (
        <BillingReadError
          error={billing.error}
          onRetry={() => void billing.refetch()}
          testID="bl5.error"
        />
      );
    }
    if (!stage || !subscription?.grace_ends_at) {
      return (
        <Text muted testID="bl5.none">
          {t('billing.grace.none')}
        </Text>
      );
    }
    return (
      <View className="gap-3" testID={`bl5.${stage}`}>
        <Text variant="h2" accessibilityRole="header">
          {t(`billing.grace.title.${stage}`)}
        </Text>
        <Text>
          {fillMessage(t('billing.grace.body'), {
            plan: t(`plan.${subscription.plan}`),
            date: longDate(subscription.grace_ends_at, locale),
          })}
        </Text>
        {url ? (
          <Button
            label={
              isStoreBilled(subscription)
                ? fillMessage(t('billing.grace.inStore'), {
                    store: t(storeNameKey(subscription.billed_via)),
                  })
                : t('billing.grace.onWeb')
            }
            testID="bl5.update"
            onPress={() => void Linking.openURL(url).catch(() => undefined)}
          />
        ) : subscription && !isStoreBilled(subscription) ? (
          <Text muted testID="bl5.manageOnWeb">
            {t('billing.payment.manageOnWeb')}
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL5">
      <View className="px-4">
        <AuthHeader title={t('billing.title')} onBack={() => router.back()} />
      </View>
      <View className="gap-4 px-4">
        {body()}
        {/* What to keep if the payment never goes through (BL6, P-0934). */}
        <LapseLink testID="bl5.lapse" />
      </View>
    </SafeAreaView>
  );
}
