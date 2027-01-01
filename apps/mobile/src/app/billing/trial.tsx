import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { Linking, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { BillingReadError } from '@/components/billing/read-error';
import { ErrorText } from '@/components/feedback';
import {
  BILLING_KEY,
  TRIAL_KEY,
  billingCalls,
  httpsOnly,
  isStoreBilled,
  longDate,
  trialStage,
  usePurchaseLinkOut,
} from '@/lib/billing';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';
import { storeAvailable } from '@/lib/store';
import { useCaptureProtection } from '@/lib/capture-protection';
import { useIsOnline } from '@/lib/network';

/**
 * BL7 the Premium trial (MOD-10-MOB-03, P-0899; coordinator, 23 Dec 2026): the offer when
 * `GET /v1/billing/trial` says eligible, with "Start on the web" (the billing web app; hidden while
 * its address is not set; the store trial waits for the store SDK); a running trial with its end
 * date and Cancel trial; its last day with Keep Premium (on the web). Cancel follows where it
 * started: a store trial (a store subscription in `trialing`) in the store, otherwise
 * `POST /v1/billing/trial/cancel` (Premium stays until it ends).
 */
export default function Trial() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const eligibility = useQuery({ queryKey: TRIAL_KEY, queryFn: billingCalls.trial });
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  // P-1110: starting or keeping a plan on the web only while the link-out is allowed.
  const webApp = usePurchaseLinkOut();
  const [busy, setBusy] = useState(false);
  // P-1167 (N7): cancelling needs the server (or the store), so offline it is off with the reason.
  const offline = useIsOnline() === false;
  const [failure, setFailure] = useState<string | null>(null);

  const stage = trialStage(eligibility.data, eligibility.dataUpdatedAt);
  const trial = eligibility.data?.trial ?? null;
  const subscription = billing.data?.subscription ?? null;
  const storeTrial = subscription?.status === 'trialing' && isStoreBilled(subscription);

  const cancel = async () => {
    if (storeTrial) {
      const storeUrl = httpsOnly(billing.data?.store_manage_url);
      if (storeUrl) void Linking.openURL(storeUrl).catch(() => undefined);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await billingCalls.cancelTrial();
      await queryClient.invalidateQueries({ queryKey: BILLING_KEY });
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };
  const onWeb = (label: string, testID: string) =>
    webApp ? (
      <Button
        label={label}
        testID={testID}
        onPress={() => void Linking.openURL(webApp).catch(() => undefined)}
      />
    ) : (
      <Text muted testID={`${testID}.unavailable`}>
        {t('billing.purchase.unavailable')}
      </Text>
    );

  const body = () => {
    if (eligibility.isPending) return <Skeleton className="h-24 w-full rounded" />;
    // A failed read is never "no trial for you" (P-1011, M18).
    if (!eligibility.data) {
      return (
        <BillingReadError
          error={eligibility.error}
          onRetry={() => void eligibility.refetch()}
          testID="bl7.error"
        />
      );
    }
    if (stage === 'offer') {
      return (
        <View className="gap-3" testID="bl7.offer">
          <Text variant="h2" accessibilityRole="header">
            {fillMessage(t('billing.trial.offerDays'), { days: eligibility.data?.trial_days ?? 0 })}
          </Text>
          <Text>{t('billing.trial.offerBody')}</Text>
          {/* P-1341 part 3: in a build with the store purchase, the trial starts on P5. */}
          {storeAvailable() ? (
            <Button
              label={t('billing.trial.start')}
              testID="bl7.start"
              disabled={offline}
              onPress={() => router.push('/upgrade/pay?plan=premium' as Href)}
            />
          ) : (
            onWeb(t('billing.trial.startOnWeb'), 'bl7.start')
          )}
        </View>
      );
    }
    if (trial && (stage === 'started' || stage === 'lastDay')) {
      return (
        <View className="gap-3" testID={`bl7.${stage}`}>
          <Text variant="h2" accessibilityRole="header">
            {stage === 'lastDay'
              ? t('billing.trial.lastDay')
              : fillMessage(t('billing.trial.endsOn'), { date: longDate(trial.ends_at, locale) })}
          </Text>
          {stage === 'lastDay' ? onWeb(t('billing.trial.keep'), 'bl7.keep') : null}
          <Button
            label={t('billing.trial.cancel')}
            variant="secondary"
            testID="bl7.cancel"
            disabled={busy || offline || (storeTrial && !billing.data?.store_manage_url)}
            onPress={() => void cancel()}
          />
          {offline ? (
            <Text variant="body-sm" muted testID="bl7.offline">
              {t('error.no_connection')}
            </Text>
          ) : null}
        </View>
      );
    }
    if (trial && stage === 'cancelled') {
      return (
        <Text testID="bl7.cancelled">
          {fillMessage(t('billing.trial.cancelled'), { date: longDate(trial.ends_at, locale) })}
        </Text>
      );
    }
    return (
      <Text muted testID="bl7.none">
        {t('billing.trial.none')}
      </Text>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL7">
      <View className="px-4">
        <AuthHeader title={t('billing.trial.title')} onBack={() => router.back()} />
      </View>
      <View className="gap-4 px-4">
        {body()}
        {failure ? <ErrorText testID="bl7.error">{failure}</ErrorText> : null}
      </View>
    </SafeAreaView>
  );
}
