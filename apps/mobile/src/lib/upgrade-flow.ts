import type { UpgradePlan } from '@1minitman/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { Linking } from 'react-native';
import { usePurchaseLinkOut } from './billing';
import { toAppError } from './errors';
import { ENTITLEMENTS_KEY, profileCalls } from './profile';
import { storeAvailable } from './store';
import { upgradeCalls, upgradeKey, type UpgradeView } from './upgrade';

/**
 * The Premium and Gold flows' steps on the phone (MOD-04-MOB-04, P-0924): where each step lives,
 * and where Continue goes. A screen opened with `?flow=premium|gold` is in that flow: it reads
 * `GET /v1/upgrade?plan=` for the steps and, once saved, goes to the next step not done. With
 * `?return=pm1` (PM1's rows) it goes back to PM1 instead, and reads no flow. D15 starts a flow;
 * until it exists only PM1's rows open these screens (coordinator, 23 Dec 2026).
 */

export type FlowStep = UpgradeView['steps'][number]['step'];

const RANK = { free: 0, premium: 1, gold: 2 } as const;

/** P5 or GD5, the in-app store's pay step (P-1341), for a build that has the store purchase. */
export const payHref = (plan: UpgradePlan) => `/upgrade/pay?plan=${plan}`;

/** Where a step's screen is; null for payment, which is P5/GD5's or the billing web app's. */
export const stepHref = (plan: UpgradePlan, step: FlowStep): string | null => {
  switch (step) {
    case 'lifestyle':
      return `/upgrade/lifestyle?flow=${plan}`;
    case 'career':
      return `/upgrade/career?flow=${plan}`;
    case 'preferences':
      return `/upgrade/preferences?flow=${plan}`;
    case 'media':
      return `/upgrade/media?plan=${plan}&flow=${plan}`;
    case 'international':
      return `/upgrade/international?flow=${plan}`;
    case 'safety_briefing':
      return `/upgrade/safety-briefing?flow=${plan}`;
    default:
      return null;
  }
};

/**
 * The step after `current` that is not done yet, in the flow's order; null when none is left.
 * A step skipped ("Skip for now") stays open, so it is not looked for again behind the member.
 */
export const followingStep = (view: UpgradeView | undefined, current: FlowStep) => {
  if (!view) return null;
  const at = view.steps.findIndex((entry) => entry.step === current);
  return view.steps.slice(at + 1).find((entry) => !entry.done)?.step ?? null;
};

export const flowOf = (value: string | string[] | undefined): UpgradePlan | null =>
  value === 'premium' || value === 'gold' ? value : null;

/**
 * A step screen's flow: the steps (read only below the flow's plan, since a read once the plan is
 * held delivers its pending action, P-0877) and `goOn`, which leaves the step for the next one, the
 * payment on the billing web app (https only; none while it is unset), or PM1.
 */
export const useUpgradeFlow = (current: FlowStep) => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{ flow?: string; return?: string }>();
  const flow = flowOf(params.flow);
  const toPm1 = params.return === 'pm1';
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const below =
    flow !== null && entitlements.data !== undefined && RANK[entitlements.data.plan] < RANK[flow];
  const view = useQuery({
    queryKey: upgradeKey(flow ?? 'premium'),
    queryFn: () => upgradeCalls.view(flow ?? 'premium'),
    enabled: below && !toPm1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  // P-1110: the pay step opens the web checkout only while the link-out is allowed.
  const webApp = usePurchaseLinkOut();
  const inFlow = below && !toPm1 && view.data !== undefined;
  // P-1013 (TRX-789) M20: the flow's read refused (403, 409, 503): the screen shows why with Retry,
  // and Continue stays put instead of silently going back.
  const entitlementsFailed = entitlements.data === undefined ? entitlements.error : null;
  const viewFailed = below && view.data === undefined ? view.error : null;
  const failedRead = flow !== null && !toPm1 ? (entitlementsFailed ?? viewFailed) : null;
  const failed = failedRead ? toAppError(failedRead) : null;
  const retry = () => {
    if (entitlementsFailed) void entitlements.refetch();
    else void view.refetch();
  };
  const next = inFlow ? followingStep(view.data, current) : null;
  // P-1341: inside the app every plan is bought through the store (MOD-10 rule 2), so P5/GD5
  // comes first; the web checkout only where this build has no store purchase (P-1110).
  const store = storeAvailable();
  const inAppPay = inFlow && next === 'pay' && store && flow ? payHref(flow) : null;
  const pay = inFlow && next === 'pay' && !store ? webApp : null;
  /** The flow has reached payment, but there is no way to pay in this app (P-1110). */
  const payUnavailable = inFlow && next === 'pay' && !store && webApp === null;

  const goOn = async () => {
    if (failed) return;
    if (toPm1 || !flow || !inFlow) {
      router.back();
      return;
    }
    // The step's own write recorded it (P-0877): read the steps again before moving on.
    await queryClient.invalidateQueries({ queryKey: upgradeKey(flow) });
    const fresh = queryClient.getQueryData<UpgradeView>(upgradeKey(flow));
    const after = followingStep(fresh ?? view.data, current);
    const href = after ? stepHref(flow, after) : null;
    if (href) router.replace(href as Href);
    else if (after === 'pay' && storeAvailable()) router.replace(payHref(flow) as Href);
    else if (after === 'pay' && webApp) void Linking.openURL(webApp).catch(() => undefined);
    else router.back();
  };

  return {
    flow,
    inFlow,
    view: view.data,
    limits: view.data?.media_limits ?? null,
    next,
    pay,
    inAppPay,
    payUnavailable,
    goOn,
    failed,
    retry,
  };
};
