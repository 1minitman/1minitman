import { Button, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Linking, Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { AuthHeader } from '@/components/auth/auth-header';
import { BillingReadError } from '@/components/billing/read-error';
import {
  BILLING_KEY,
  BILLING_WEB_APP_KEY,
  CANCEL_REASONS,
  billingCalls,
  isStoreBilled,
  manageUrl,
  storeNameKey,
  type CancelReason,
} from '@/lib/billing';
import { useConfig } from '@/lib/config';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { useRefetchOnFocus } from '@/lib/intros';
import { useCaptureProtection } from '@/lib/capture-protection';

/**
 * BL3 "Before you go" (MOD-10-MOB-03, P-0899): why they are leaving (the board's reasons), Keep my
 * plan, and a way to make the app fit better (filters, D1·F). The cancel itself happens where the
 * plan is billed: the store's own page, or the billing web app for a web plan (the API's web
 * cancel answers 403 `web_only` to the app, P-0593); the reasons are recorded only on the web
 * path. Coming back, the plan is read again and, once it is ending, BL4 shows.
 */
export default function CancelPlan() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const select = useHaptic('selection');
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  useRefetchOnFocus(billing.refetch);
  const webApp = useConfig(BILLING_WEB_APP_KEY, z.url().nullable(), null);
  const [reasons, setReasons] = useState<CancelReason[]>([]);
  const [opened, setOpened] = useState(false);
  const banner = billing.data?.banner;
  useEffect(() => {
    if (opened && (banner === 'cancelled_ends_soon' || banner === 'switching_down')) {
      router.replace('/billing/changed');
    }
  }, [opened, banner, router]);

  const subscription = billing.data?.subscription ?? null;
  const url = manageUrl(billing.data, webApp);
  const store = isStoreBilled(subscription);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL3">
      <View className="px-4">
        <AuthHeader title={t('billing.cancel.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">
        <Text>{t('billing.cancel.why')}</Text>
        <View className="gap-1" accessibilityRole="list">
          {CANCEL_REASONS.map((reason) => {
            const checked = reasons.includes(reason);
            return (
              <Pressable
                key={reason}
                accessibilityRole="checkbox"
                accessibilityState={{ checked }}
                className="min-h-12 flex-row items-center gap-3"
                onPress={() => {
                  select();
                  setReasons((now) =>
                    now.includes(reason) ? now.filter((r) => r !== reason) : [...now, reason],
                  );
                }}
                testID={`bl3.reason.${reason}`}
              >
                <Text>{checked ? '☑' : '☐'}</Text>
                <Text className="flex-1">{t(`billing.cancel.reason.${reason}`)}</Text>
              </Pressable>
            );
          })}
        </View>
        {reasons.includes('few') ? (
          <Button
            label={t('billing.cancel.filters')}
            variant="ghost"
            testID="bl3.filters"
            onPress={() => router.push('/filters')}
          />
        ) : null}
        <Button label={t('billing.cancel.keep')} testID="bl3.keep" onPress={() => router.back()} />
        {/* Where to cancel needs the plan: a failed read says so, never a missing link (M18). */}
        {!billing.isPending && !billing.data ? (
          <BillingReadError
            error={billing.error}
            onRetry={() => void billing.refetch()}
            testID="bl3.error"
          />
        ) : null}
        {url && subscription ? (
          <View className="gap-1">
            <Button
              label={
                store
                  ? fillMessage(t('billing.cancel.inStore'), {
                      store: t(storeNameKey(subscription.billed_via)),
                    })
                  : t('billing.cancel.onWeb')
              }
              variant="secondary"
              testID="bl3.cancel"
              onPress={() => {
                setOpened(true);
                void Linking.openURL(url).catch(() => undefined);
              }}
            />
            <Text variant="caption" muted testID="bl3.where">
              {t(store ? 'billing.cancel.storeNote' : 'billing.cancel.webNote')}
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
