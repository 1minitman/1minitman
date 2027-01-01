import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { billingCalls, storeNameKey, TRIAL_KEY } from '@/lib/billing';
import { useCaptureProtection } from '@/lib/capture-protection';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { PLANS_KEY, plansCalls } from '@/lib/plans';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import {
  storeAvailable,
  storeBuy,
  storePackageFor,
  storeProviderFor,
  storeTrialPeriod,
  storeTrialEligible,
  useStoreMember,
  type BuyOutcome,
} from '@/lib/store';
import { flowOf } from '@/lib/upgrade-flow';

/** How often the plan is read again after paying, and when the screen stops waiting (P-1341). */
export const PAY_TIMING = { pollMs: 3000, giveUpMs: 60_000 };

const RANK = { free: 0, premium: 1, gold: 2 } as const;

type Phase =
  | { kind: 'ready' }
  | { kind: 'sheet' }
  | { kind: 'pending' }
  | { kind: 'declined'; why: Extract<BuyOutcome, { kind: 'declined' }>['why'] }
  | { kind: 'confirming' }
  | { kind: 'slow' };

const DECLINED: Record<Extract<Phase, { kind: 'declined' }>['why'], MessageKey> = {
  network: 'billing.pay.network',
  other_account: 'billing.pay.otherAccount',
  other: 'billing.pay.declined',
};

/**
 * P5 (Premium) and GD5 (Gold), the pay step (MOD-10-MOB-01, P-1341 part 2): the plan's price in the
 * member's store, as the store words it, and its sheet. MOD-10 §7's states: ready, the sheet open,
 * pending (Ask to Buy, a Play payment being made), declined (with why and Try again), and paid but
 * not yet confirmed: the plan is read again until the store's webhook has granted it, when P6 or
 * GD6 opens (PlanActivation); after a minute the screen says the plan will still arrive. Never
 * queued offline. Each state is announced.
 */
export default function Pay() {
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const plan = flowOf(useLocalSearchParams<{ plan?: string }>().plan) ?? 'premium';
  const [phase, setPhase] = useState<Phase>({ kind: 'ready' });
  const store = t(storeNameKey(storeProviderFor(Platform.OS) ?? 'app_store'));

  const plans = useQuery({ queryKey: PLANS_KEY, queryFn: plansCalls.list });
  // P-1341 part 3 (GAP-MOD10-38): Premium's trial is offered only when the API says this member
  // is eligible; a failed read offers no trial (the plain price), never a trial by mistake.
  const trialOffer = plan === 'premium';
  const eligibility = useQuery({
    queryKey: TRIAL_KEY,
    queryFn: billingCalls.trial,
    enabled: trialOffer,
  });
  const trialKnown = !trialOffer || !eligibility.isPending;
  // Wait for the store to be signed in as the member (a cold-start link renders before that).
  const buyer = useStoreMember((state) => state.id);
  const pack = useQuery({
    queryKey: ['store', 'package', plan, buyer, eligibility.data?.eligible === true],
    queryFn: async () => {
      // The trial is shown only when the API and the store agree (reviewer, #1285): the member is
      // eligible by the API, the trial product exists, the store itself gives a free trial on it,
      // and this store account can still have it. Its length is the store's, which is what runs.
      if (trialOffer && eligibility.data?.eligible) {
        const trial = await storePackageFor(plan, plans.data!, Platform.OS, true);
        const period = trial ? storeTrialPeriod(trial.product) : null;
        if (trial && period && (await storeTrialEligible(trial.product))) {
          return { pack: trial, trial: period };
        }
      }
      const plain = await storePackageFor(plan, plans.data!);
      return plain ? { pack: plain, trial: null } : null;
    },
    enabled: plans.data !== undefined && trialKnown && buyer !== null,
  });
  const entry = plans.data?.plans.find((item) => item.code === plan);
  const name = entry ? messageOr(t, entry.name_key, 'billing.pay.planFallback') : '';

  // Paid: read the plan again until it holds this plan, or a minute has gone.
  const polling = useRef(false);
  useEffect(() => {
    if (phase.kind !== 'confirming' || polling.current) return;
    polling.current = true;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const now = await queryClient
        .fetchQuery({
          queryKey: ENTITLEMENTS_KEY,
          queryFn: profileCalls.entitlements,
          staleTime: 0,
        })
        .catch(() => null);
      if (now && RANK[now.plan] >= RANK[plan]) {
        polling.current = false;
        return;
      }
      if (Date.now() - started >= PAY_TIMING.giveUpMs) {
        polling.current = false;
        setPhase({ kind: 'slow' });
        return;
      }
      timer = setTimeout(() => void tick(), PAY_TIMING.pollMs);
    };
    void tick();
    return () => {
      if (timer) clearTimeout(timer);
      polling.current = false;
    };
  }, [phase.kind, plan, queryClient]);

  const buy = async () => {
    if (!pack.data) return;
    setPhase({ kind: 'sheet' });
    const outcome = await storeBuy(pack.data.pack);
    if (outcome.kind === 'paid') setPhase({ kind: 'confirming' });
    else if (outcome.kind === 'cancelled') setPhase({ kind: 'ready' });
    else if (outcome.kind === 'pending') setPhase({ kind: 'pending' });
    else setPhase({ kind: 'declined', why: outcome.why });
  };

  const body = () => {
    // A link to P5 in a build with no store purchase: unavailable at once, nothing to wait for.
    const noStore = !storeAvailable();
    if (
      !noStore &&
      (plans.isPending || !trialKnown || buyer === null || (plans.data && pack.isPending))
    ) {
      return <Skeleton className="h-24 w-full rounded" />;
    }
    if (noStore || !pack.data) {
      return (
        <Text muted testID="pay.unavailable">
          {t('billing.purchase.unavailable')}
        </Text>
      );
    }
    const waiting = phase.kind === 'confirming' || phase.kind === 'slow';
    return (
      <View className="gap-4">
        <Text variant="h3" testID="pay.price">
          {pack.data.trial !== null
            ? fillMessage(t('billing.pay.trial'), {
                unit: pack.data.trial.unit,
                count: pack.data.trial.count,
                price: pack.data.pack.product.priceString,
              })
            : fillMessage(t('billing.pay.price'), { price: pack.data.pack.product.priceString })}
        </Text>
        <Text muted testID="pay.renews">
          {fillMessage(t('billing.pay.renews'), { store })}
        </Text>
        {phase.kind === 'pending' ? (
          <Text accessibilityLiveRegion="polite" testID="pay.pending">
            {fillMessage(t('billing.pay.pending'), { store })}
          </Text>
        ) : null}
        {phase.kind === 'declined' ? (
          <ErrorText testID="pay.declined">
            {fillMessage(t(DECLINED[phase.why]), { store })}
          </ErrorText>
        ) : null}
        {phase.kind === 'confirming' ? (
          <Text accessibilityLiveRegion="polite" testID="pay.confirming">
            {t('billing.pay.confirming')}
          </Text>
        ) : null}
        {phase.kind === 'slow' ? (
          <Text accessibilityLiveRegion="polite" testID="pay.slow">
            {t('billing.pay.slow')}
          </Text>
        ) : null}
        {!online && !waiting ? (
          <Text muted testID="pay.offline">
            {t('billing.pay.offline')}
          </Text>
        ) : null}
        {phase.kind === 'slow' ? (
          <Button label={t('billing.pay.done')} testID="pay.done" onPress={() => router.back()} />
        ) : waiting ? null : (
          <Button
            label={fillMessage(
              t(
                phase.kind === 'declined'
                  ? 'billing.pay.tryAgain'
                  : pack.data.trial !== null
                    ? 'billing.pay.startTrial'
                    : 'billing.pay.buy',
              ),
              { store },
            )}
            testID="pay.buy"
            disabled={!online || phase.kind === 'sheet' || phase.kind === 'pending'}
            onPress={() => void buy()}
          />
        )}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID={plan === 'gold' ? 'screen.GD5' : 'screen.P5'}>
      <View className="px-4">
        <AuthHeader title={name || t('billing.pay.planFallback')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">{body()}</ScrollView>
    </SafeAreaView>
  );
}
