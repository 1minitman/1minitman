import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { Linking, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { LapseLink } from '@/components/billing/lapse-link';
import { RestorePurchases } from '@/components/billing/restore-purchases';
import {
  BILLING_KEY,
  BILLING_WEB_APP_KEY,
  TRIAL_KEY,
  billingCalls,
  canCancel,
  httpsOnly,
  knownBanner,
  longDate,
  manageUrl,
  storeNameKey,
  trialStage,
  type MemberBilling,
  usePurchaseLinkOut,
} from '@/lib/billing';
import { useConfig } from '@/lib/config';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useRefetchOnFocus } from '@/lib/intros';
import { errorText, useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';
import { useCaptureProtection } from '@/lib/capture-protection';
import { useLoadState } from '@/lib/load-state';

type Notice = { text: string; action: string | null; onPress: (() => void) | null };

/**
 * BL1 Plan & billing (MOD-10-MOB-03 part 2, P-0908; replaces P-0899's minimal hub). The server's
 * banner (`GET /v1/me/billing`, one at a time, GAP-MOD10-34) as a standard notice with its action
 * (coordinator's ruling on GAP-MOD10-11): on hold (the store retries the payment; update it in the
 * store), grace (BL5), trial (BL7), ending or switching to a lower plan (BL4); none when active or
 * free, and none for a kind the app does not know (logged). Then the plan, when it renews or ends,
 * where it is billed, and a web plan's saved card (brand, last four and expiry only, rule 19) with
 * "Change card" on the billing web app (hidden while its address is not set). Then Billing history
 * (BL2), the trial (BL7) when it can be offered or runs, and Cancel plan (BL3) while it can be.
 * Then "Restore purchases" where the store purchase exists (P-1341). From D17's Plan row; read
 * again on focus.
 */
export default function PlanAndBilling() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  const trial = useQuery({ queryKey: TRIAL_KEY, queryFn: billingCalls.trial });
  useRefetchOnFocus(billing.refetch);
  const webApp = useConfig(BILLING_WEB_APP_KEY, z.url().nullable(), null);
  const go = (route: string) => () => router.push(route as Href);
  const open = (url: string) => () => void Linking.openURL(url).catch(() => undefined);
  const cardLink = usePurchaseLinkOut();

  const noticeOf = (data: MemberBilling): Notice | null => {
    const subscription = data.subscription;
    const store = subscription ? t(storeNameKey(subscription.billed_via)) : '';
    switch (knownBanner(data.banner)) {
      case 'on_hold': {
        // The store's page opens only over https, as every other billing link (P-1011).
        const storeUrl = httpsOnly(data.store_manage_url);
        return {
          text: fillMessage(t('billing.notice.onHold'), { store }),
          action: storeUrl ? fillMessage(t('billing.grace.inStore'), { store }) : null,
          onPress: storeUrl ? open(storeUrl) : null,
        };
      }
      case 'grace':
        return {
          text: t('billing.grace.row'),
          action: t('billing.notice.see'),
          onPress: go('/billing/grace'),
        };
      case 'trial': {
        const ends = data.trial?.ends_at ?? subscription?.trial_end ?? null;
        return {
          text: ends
            ? fillMessage(t('billing.notice.trial'), { date: longDate(ends, locale) })
            : t('billing.trial.title'),
          action: t('billing.notice.see'),
          onPress: go('/billing/trial'),
        };
      }
      case 'cancelled_ends_soon':
      case 'switching_down':
        return {
          text: t('billing.changed.row'),
          action: t('billing.notice.see'),
          onPress: go('/billing/changed'),
        };
      default:
        return null;
    }
  };

  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  const billingLoad = useLoadState(billing);
  const body = () => {
    if (billingLoad.waiting) return <Skeleton className="h-24 w-full rounded" />;
    if (!billing.data) {
      return (
        <View className="gap-2">
          <ErrorText testID="billing.error">
            {errorText(t, billingLoad.error ?? toAppError(billing.error))}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="billing.retry"
            onPress={billingLoad.retry}
          />
        </View>
      );
    }
    const data = billing.data;
    const subscription = data.subscription;
    const ending = subscription?.cancel_at_period_end || subscription?.scheduled_plan;
    const notice = noticeOf(data);
    const stage = trialStage(trial.data, trial.dataUpdatedAt);
    const card = data.payment_method;
    const cardLine =
      card && card.brand && card.last4
        ? [
            `${card.brand} •••• ${card.last4}`,
            card.exp_month && card.exp_year
              ? fillMessage(t('billing.card.expires'), {
                  date: `${String(card.exp_month).padStart(2, '0')}/${String(card.exp_year).slice(-2)}`,
                })
              : null,
          ]
            .filter(Boolean)
            .join(' · ')
        : null;
    return (
      <View className="gap-3">
        {notice ? (
          <View
            className="gap-2 rounded border border-border p-3"
            accessibilityRole="summary"
            testID={`bl1.notice.${data.banner}`}
          >
            <Text accessibilityLiveRegion="polite">{notice.text}</Text>
            {notice.action && notice.onPress ? (
              <Button
                label={notice.action}
                variant="secondary"
                testID="bl1.notice.action"
                onPress={notice.onPress}
              />
            ) : null}
          </View>
        ) : null}
        <View className="gap-1" testID="billing.plan">
          <Text variant="h2">{t(`plan.${data.plan}`)}</Text>
          {subscription ? (
            <>
              <Text muted testID="billing.renewal">
                {fillMessage(t(ending ? 'billing.endsOn' : 'billing.renewsOn'), {
                  date: longDate(subscription.current_period_end, locale),
                })}
              </Text>
              <Text muted testID="bl1.billedVia">
                {t(`billing.billedVia.${subscription.billed_via}` as MessageKey)}
              </Text>
            </>
          ) : null}
        </View>
        {cardLine ? (
          <View className="gap-1" testID="bl1.card">
            <Text>{cardLine}</Text>
            {/* P-1110: entering card details is a payment link; only while the link-out is allowed. */}
            {cardLink ? (
              <Button
                label={t('billing.card.change')}
                variant="ghost"
                testID="bl1.card.change"
                onPress={open(cardLink)}
              />
            ) : (
              <Text muted testID="bl1.card.manageOnWeb">
                {t('billing.payment.manageOnWeb')}
              </Text>
            )}
          </View>
        ) : null}
        <Button
          label={t('billing.history.title')}
          variant="secondary"
          testID="billing.history"
          onPress={go('/billing/history')}
        />
        {/* BL6 while a lapse is coming (P-0934). */}
        <LapseLink testID="bl1.lapse" />
        {stage ? (
          <Button
            label={t('billing.trial.title')}
            variant="secondary"
            testID="billing.trial"
            onPress={go('/billing/trial')}
          />
        ) : null}
        {/* P-1341: the store's purchases on this device, re-read by the API. */}
        <RestorePurchases />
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
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL1">
      <View className="px-4">
        <AuthHeader title={t('billing.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">{body()}</ScrollView>
    </SafeAreaView>
  );
}
