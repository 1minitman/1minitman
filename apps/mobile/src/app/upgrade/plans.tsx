import type { UpgradePlan } from '@1minitman/contracts';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { Linking, Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { usePurchaseLinkOut } from '@/lib/billing';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, messageOr, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { PLANS_KEY, plansCalls } from '@/lib/plans';
import { canChoose, onward, preselected, type HeldPlan } from '@/lib/plans-choice';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { storeAvailable, storePackageFor, useStoreMember } from '@/lib/store';
import { upgradeCalls, upgradeKey } from '@/lib/upgrade';

/**
 * D15 Plans (MOD-10-MOB-01, P-1434; plan §3 D15, §7 "Gating and upsell"): the paid plans by rank
 * from `GET /v1/plans` (name, tagline, tier ring; perk lines only when their keys are known,
 * GAP-MOD10-02), each with the store's own localised price (never a number of ours: while the
 * store has none, "the price shows at checkout"), the member's plan marked from
 * `GET /v1/me/entitlements`, and the plan the trigger named pre-selected (the route's `plan` only
 * picks, P-1457). Continue reads `GET /v1/upgrade?plan=` and goes to the first step not done,
 * then the pay step (P5/GD5), or the billing web app where this build has no store purchase.
 * Until Black Badge verification exists in the app (B0, MOD-06-MOB-01), an unverified member sees
 * the plans but no Continue, with why (coordinator, 2 Jan 2027). Billing opens BL1. Coordinator
 * ruling: default layout, no board. Copy: placeholders (GAP-MOD10-128).
 */
export default function Plans() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const param = useLocalSearchParams<{ plan?: string }>().plan;
  const plans = useQuery({ queryKey: PLANS_KEY, queryFn: plansCalls.list });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const held: HeldPlan | null = entitlements.data?.plan ?? null;
  const [picked, setPicked] = useState<UpgradePlan | null>(null);
  const chosen = picked ?? (held ? preselected(param, held) : null);
  const buyer = useStoreMember((state) => state.id);
  const store = storeAvailable();
  const prices = useQuery({
    queryKey: ['store', 'prices', buyer],
    queryFn: async () => {
      const found: Partial<Record<UpgradePlan, string>> = {};
      for (const plan of ['premium', 'gold'] as const) {
        const pack = await storePackageFor(plan, plans.data!).catch(() => null);
        if (pack) found[plan] = pack.product.priceString;
      }
      return found;
    },
    enabled: store && plans.data !== undefined && buyer !== null,
  });
  const webApp = usePurchaseLinkOut();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const paid = (plans.data?.plans ?? [])
    .filter((plan) => plan.code !== 'free')
    .sort((a, b) => a.rank - b.rank);
  const verified = entitlements.data?.is_verified ?? false;

  const goOn = async () => {
    if (!chosen) return;
    setBusy(true);
    setFailure(null);
    setUnavailable(false);
    try {
      const view = await queryClient.fetchQuery({
        queryKey: upgradeKey(chosen),
        queryFn: () => upgradeCalls.view(chosen),
        staleTime: 0,
      });
      const next = onward(chosen, view, store, webApp);
      if (next.kind === 'step' || next.kind === 'pay') router.push(next.href as Href);
      else if (next.kind === 'web') await Linking.openURL(next.url).catch(() => undefined);
      else setUnavailable(true);
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };

  const loadError = plans.error ?? entitlements.error;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D15">
      <View className="px-4">
        <AuthHeader title={t('d15.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">
        {loadError ? (
          <View className="gap-3">
            <ErrorText testID="d15.loadError">{errorText(t, toAppError(loadError))}</ErrorText>
            <Button
              label={t('common.retry')}
              variant="secondary"
              onPress={() => {
                void plans.refetch();
                void entitlements.refetch();
              }}
              testID="d15.retry"
            />
          </View>
        ) : !plans.data || !held ? (
          <Skeleton className="h-48 w-full rounded" />
        ) : (
          <View accessibilityRole="radiogroup" className="gap-3 md:flex-row">
            {paid.map((plan) => {
              const code = plan.code as UpgradePlan;
              const mine = held === code;
              const open = canChoose(code, held);
              const on = chosen === code;
              const perks = plan.key_perk_keys
                .map((key) => t(key as never) as string | undefined)
                .filter((line): line is string => typeof line === 'string' && line.length > 0);
              const price = prices.data?.[code];
              const tagline = plan.tagline_key
                ? (t(plan.tagline_key as never) as string | undefined)
                : undefined;
              return (
                <Pressable
                  key={code}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on, disabled: !open }}
                  disabled={!open}
                  onPress={() => {
                    select();
                    setPicked(code);
                  }}
                  className={`gap-2 rounded p-4 md:flex-1 ${
                    on ? 'border-2 border-fg' : 'border border-border-strong'
                  } ${open || mine ? '' : 'opacity-50'}`}
                  testID={`d15.plan.${code}`}
                >
                  <View className="flex-row items-center gap-3">
                    <View
                      className="h-5 w-5 rounded-full border-2"
                      style={{ borderColor: plan.tier_colour.light }}
                    />
                    <Text variant="title" className="flex-1">
                      {messageOr(t, plan.name_key, 'billing.pay.planFallback')}
                    </Text>
                    {mine ? (
                      <Text variant="caption" muted testID={`d15.current.${code}`}>
                        {t('d15.current')}
                      </Text>
                    ) : null}
                  </View>
                  {tagline ? <Text muted>{tagline}</Text> : null}
                  <Text testID={`d15.price.${code}`}>{price ?? t('d15.priceAtCheckout')}</Text>
                  {perks.length > 0 ? (
                    <View className="gap-1" testID={`d15.perks.${code}`}>
                      {perks.map((line) => (
                        <Text key={line} variant="body-sm">
                          {`• ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        )}

        {plans.data && held ? (
          <>
            <Text variant="caption" muted testID="d15.renews">
              {t('d15.renews')}
            </Text>
            {!chosen ? (
              <Text testID="d15.top">{t('d15.top')}</Text>
            ) : !verified ? (
              <Text testID="d15.verifyFirst">{t('d15.verifyFirst')}</Text>
            ) : (
              <Button
                label={fillMessage(t('d15.continue'), {
                  plan: messageOr(
                    t,
                    paid.find((plan) => plan.code === chosen)?.name_key ?? '',
                    'billing.pay.planFallback',
                  ),
                })}
                onPress={() => void goOn()}
                disabled={busy || !online}
                testID="d15.continue"
              />
            )}
          </>
        ) : null}
        {!online ? (
          <Text variant="body-sm" muted testID="d15.offline">
            {t('error.no_connection')}
          </Text>
        ) : null}
        {unavailable ? (
          <Text muted testID="d15.unavailable">
            {t('billing.purchase.unavailable')}
          </Text>
        ) : null}
        {failure ? <ErrorText testID="d15.error">{failure}</ErrorText> : null}
        <Button
          label={t('d15.billing')}
          variant="ghost"
          onPress={() => router.push('/billing')}
          testID="d15.billing"
        />
      </ScrollView>
    </SafeAreaView>
  );
}
