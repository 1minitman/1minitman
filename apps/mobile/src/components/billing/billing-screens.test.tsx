import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as WebBrowser from 'expo-web-browser';
import type { ReactElement } from 'react';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { Linking } from 'react-native';
import BillingHub from '@/app/billing';
import CancelPlan from '@/app/billing/cancel';
import PlanChanged from '@/app/billing/changed';
import Grace from '@/app/billing/grace';
import BillingHistory from '@/app/billing/history';
import Trial from '@/app/billing/trial';
import { billingCalls } from '@/lib/billing';
import {
  DAY,
  NOW,
  billing,
  eligibility,
  ledger,
  runningTrial,
  subscription,
} from '@/lib/billing.test-support';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { lapseCalls } from '@/lib/lapse';
import { lapse } from '@/lib/lapse.test-support';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { reportError } from '@/lib/sentry';
import { useFlagsStore } from '@/stores/flags';

// MOD-10-MOB-03 (P-0899): the hub, BL2, BL3, BL4, BL5 and BL7 against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockFocus: { effect: (() => void) | null } = { effect: null };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useFocusEffect: (effect: () => void) => {
    mockFocus.effect = effect;
  },
}));
// P-1341: no store purchase in this build unless a test says so.
const mockStoreAvailable = jest.fn(() => false);
jest.mock('@/lib/store', () => ({
  storeAvailable: () => mockStoreAvailable(),
  restoreStorePurchases: jest.fn(),
}));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(async () => ({})) }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-screen-capture', () => ({
  usePreventScreenCapture: jest.fn(),
  enableAppSwitcherProtectionAsync: jest.fn(() => Promise.resolve()),
  disableAppSwitcherProtectionAsync: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/lapse', () => ({
  ...jest.requireActual('@/lib/lapse'),
  lapseCalls: { view: jest.fn(), save: jest.fn() },
}));
jest.mock('@/lib/billing', () => ({
  ...jest.requireActual('@/lib/billing'),
  billingCalls: {
    billing: jest.fn(),
    history: jest.fn(),
    invoicePdf: jest.fn(),
    trial: jest.fn(),
    cancelTrial: jest.fn(),
  },
}));

const calls = jest.mocked(billingCalls);
const WEB = 'https://billing.example.test';
const STORE = 'https://apps.example.test/account/subscriptions';
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const show = async (ui: ReactElement) => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await flush();
};
const withWebApp = (url: string | null) =>
  useConfigStore.setState({ config: CONFIG({ config: { 'billing.web_app_url': url } }) });
const web = (over = {}) =>
  billing({
    subscription: subscription({ billed_via: 'flutterwave', ...over }),
    store_manage_url: null,
  });

let openURL: jest.SpyInstance;
afterEach(() => client?.clear());
beforeEach(() => {
  // P-1110: these tests describe the link-out allowed; the flag-off state has its own tests.
  useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': true });
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({ config: null });
  calls.billing.mockResolvedValue(billing());
  calls.trial.mockResolvedValue(eligibility());
  // No lapse coming: the API answers 409 and no BL6 link shows (P-0934).
  jest.mocked(lapseCalls.view).mockRejectedValue(problem('illegal_state', 409));
});

describe('the way to BL6 from BL1, BL4 and BL5 (P-0934)', () => {
  const screens = [
    ['BL1', <BillingHub key="bl1" />, 'bl1.lapse'],
    ['BL4', <PlanChanged key="bl4" />, 'bl4.lapse'],
    ['BL5', <Grace key="bl5" />, 'bl5.lapse'],
  ] as const;

  it.each(screens)('%s: no link while no lapse is coming', async (_name, ui, id) => {
    await show(ui);
    expect(screen.queryByTestId(id)).toBeNull();
  });

  it.each(screens)('%s: while a lapse is coming, the link opens BL6', async (_name, ui, id) => {
    jest.mocked(lapseCalls.view).mockResolvedValue(lapse());
    await show(ui);
    expect(screen.getByTestId(id)).toHaveTextContent('What to keep when your plan ends');
    await fireEvent.press(screen.getByTestId(id));
    expect(mockRouter.push).toHaveBeenCalledWith('/billing/lapse');
  });
});

describe('BL1 plan & billing (P-0908)', () => {
  it('the plan, its renewal and where it is billed; history; cancel while it can be; no notice when active', async () => {
    await show(<BillingHub />);
    expect(screen.getByTestId('screen.BL1')).toBeOnTheScreen();
    expect(screen.getByTestId('billing.plan')).toHaveTextContent(/Premium/);
    expect(screen.getByTestId('billing.renewal')).toHaveTextContent('Renews on 2 January 2027');
    expect(screen.getByTestId('bl1.billedVia')).toHaveTextContent('Billed through the App Store');
    expect(screen.queryByTestId(/^bl1\.notice\./)).toBeNull();
    expect(screen.queryByTestId('bl1.card')).toBeNull();
    await fireEvent.press(screen.getByTestId('billing.history'));
    expect(mockRouter.push).toHaveBeenCalledWith('/billing/history');
    await fireEvent.press(screen.getByTestId('billing.cancel'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/billing/cancel');
    expect(screen.queryByTestId('billing.trial')).toBeNull();
  });

  it.each([
    ['grace', { status: 'grace' as const }, '/billing/grace', /Payment didn't go through/],
    [
      'cancelled_ends_soon',
      { cancel_at_period_end: true },
      '/billing/changed',
      /Your plan is changing/,
    ],
    [
      'switching_down',
      { scheduled_plan: 'free' as const },
      '/billing/changed',
      /Your plan is changing/,
    ],
  ])(
    'the %s banner is a notice whose action opens its screen',
    async (banner, sub, route, words) => {
      calls.billing.mockResolvedValue(
        billing({ banner: banner as never, subscription: subscription(sub) }),
      );
      await show(<BillingHub />);
      expect(screen.getByTestId(`bl1.notice.${banner}`)).toHaveTextContent(words);
      await fireEvent.press(screen.getByTestId('bl1.notice.action'));
      expect(mockRouter.push).toHaveBeenCalledWith(route);
    },
  );

  it('on hold: paused while the store retries; update payment in the store', async () => {
    calls.billing.mockResolvedValue(
      billing({ banner: 'on_hold', subscription: subscription({ status: 'on_hold' }) }),
    );
    await show(<BillingHub />);
    expect(screen.getByTestId('bl1.notice.on_hold')).toHaveTextContent(
      /paused while the App Store retries the payment/,
    );
    await fireEvent.press(screen.getByTestId('bl1.notice.action'));
    expect(openURL).toHaveBeenCalledWith(STORE);
    expect(screen.queryByTestId('billing.cancel')).toBeNull();
  });

  it('trial: until when, opening BL7; the trial row when one is offered or running', async () => {
    calls.billing.mockResolvedValue(
      billing({ banner: 'trial', trial: runningTrial(3 * DAY) as never }),
    );
    calls.trial.mockResolvedValue(eligibility({ trial: runningTrial(3 * DAY) }));
    await show(<BillingHub />);
    expect(screen.getByTestId('bl1.notice.trial')).toHaveTextContent(
      /free trial until 26 December 2026/,
    );
    await fireEvent.press(screen.getByTestId('bl1.notice.action'));
    expect(mockRouter.push).toHaveBeenCalledWith('/billing/trial');
    await fireEvent.press(screen.getByTestId('billing.trial'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/billing/trial');
  });

  it('a banner the app does not know: no notice, logged, and the rest still shows', async () => {
    calls.billing.mockResolvedValue(billing({ banner: 'paused_by_store' }));
    await show(<BillingHub />);
    expect(screen.queryByTestId(/^bl1\.notice\./)).toBeNull();
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/unknown billing banner kind/) }),
    );
    expect(screen.getByTestId('billing.plan')).toBeOnTheScreen();
  });

  it("a web plan: billed on the web, its card (brand, last four, expiry); change and cancel only while the web app's address is set", async () => {
    calls.billing.mockResolvedValue({
      ...web(),
      payment_method: { brand: 'Visa', last4: '4242', exp_month: 8, exp_year: 2028 },
    });
    await show(<BillingHub />);
    expect(screen.getByTestId('bl1.billedVia')).toHaveTextContent('Billed on the web');
    expect(screen.getByTestId('bl1.card')).toHaveTextContent(/^Visa •••• 4242 · Expires 08\/28/);
    expect(screen.queryByTestId('bl1.card.change')).toBeNull();
    expect(screen.queryByTestId('billing.cancel')).toBeNull();
    await screen.unmount();
    withWebApp(WEB);
    await show(<BillingHub />);
    await fireEvent.press(screen.getByTestId('bl1.card.change'));
    expect(openURL).toHaveBeenCalledWith(WEB);
    expect(screen.getByTestId('billing.cancel')).toBeOnTheScreen();
  });

  it('with the link-out off: no change-card link, plain words instead; cancel stays (P-1110)', async () => {
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    withWebApp(WEB);
    calls.billing.mockResolvedValue({
      ...web(),
      payment_method: { brand: 'Visa', last4: '4242', exp_month: 8, exp_year: 2028 },
    });
    await show(<BillingHub />);
    expect(screen.queryByTestId('bl1.card.change')).toBeNull();
    expect(screen.getByTestId('bl1.card.manageOnWeb')).toHaveTextContent(
      'Manage your payment on the 1minitman website.',
    );
    // Cancelling stays easy: it is not a purchase (coordinator, 26 Dec 2026).
    expect(screen.getByTestId('billing.cancel')).toBeOnTheScreen();
  });

  it('a card the API gives without its brand or last four shows no card line', async () => {
    for (const payment_method of [
      { brand: 'Visa', last4: null, exp_month: 8, exp_year: 2028 },
      { brand: null, last4: '4242', exp_month: 8, exp_year: 2028 },
    ]) {
      calls.billing.mockResolvedValue({ ...web(), payment_method } as never);
      await show(<BillingHub />);
      expect(screen.getByTestId('bl1.billedVia')).toBeOnTheScreen();
      expect(screen.queryByTestId('bl1.card')).toBeNull();
      expect(screen.queryByText(/null/)).toBeNull();
      await screen.unmount();
    }
  });

  it('the free plan: no renewal line; a failed read says why, with Retry', async () => {
    calls.billing.mockResolvedValue(billing({ plan: 'free', banner: 'none', subscription: null }));
    await show(<BillingHub />);
    expect(screen.getByTestId('billing.plan')).toHaveTextContent(/Free/);
    expect(screen.queryByTestId('billing.renewal')).toBeNull();
    await screen.unmount();
    calls.billing.mockRejectedValueOnce(problem('internal', 500));
    await show(<BillingHub />);
    await fireEvent.press(screen.getByTestId('billing.retry'));
    await flush();
    expect(screen.getByTestId('billing.plan')).toBeOnTheScreen();
  });
});

describe('BL2 billing history', () => {
  it('each row reads as one item; a receipt opens its PDF; one not ready says so', async () => {
    const invoice = '0190f0f0-0000-7000-8000-0000000c0001';
    calls.history.mockResolvedValue({
      items: [
        ledger(1, { invoice_id: invoice, card_brand: 'Visa', card_last4: '4242' }),
        ledger(2, { kind: 'refund', status: 'refunded', amount_usd_cents: -1299 }),
      ],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
    calls.invoicePdf.mockResolvedValueOnce('https://files.example.test/r.pdf');
    await show(<BillingHistory />);
    expect(screen.getByTestId(`bl2.row.${ledger(1).id}`).props.accessibilityLabel).toBe(
      'Renewal, 22 December 2026, US$12.99, Paid, Visa •••• 4242',
    );
    expect(screen.getByTestId(`bl2.row.${ledger(2).id}`).props.accessibilityLabel).toMatch(
      /^Refund, .*-US\$12\.99, Refunded$/,
    );
    expect(screen.queryByTestId(`bl2.receipt.${ledger(2).id}`)).toBeNull();
    await fireEvent.press(screen.getByTestId(`bl2.receipt.${ledger(1).id}`));
    await flush();
    expect(calls.invoicePdf).toHaveBeenCalledWith(invoice);
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith('https://files.example.test/r.pdf');
    calls.invoicePdf.mockRejectedValueOnce(problem('not_rendered', 409));
    await fireEvent.press(screen.getByTestId(`bl2.receipt.${ledger(1).id}`));
    await flush();
    expect(screen.getByTestId('bl2.failure')).toHaveTextContent(/still being prepared/);
  });

  it('nothing yet says so; more pages on request, not offline', async () => {
    calls.history.mockResolvedValueOnce({
      items: [],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
    await show(<BillingHistory />);
    expect(screen.getByTestId('bl2.empty')).toBeOnTheScreen();
    await screen.unmount();
    calls.history.mockImplementation(async (cursor) =>
      cursor
        ? { items: [ledger(3)], next_cursor: null, prev_cursor: null, has_more: false }
        : { items: [ledger(1)], next_cursor: 'c2', prev_cursor: null, has_more: true },
    );
    await show(<BillingHistory />);
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('bl2.more')).toBeDisabled();
    await act(async () => useNetworkStore.setState({ online: true }));
    await fireEvent.press(screen.getByTestId('bl2.more'));
    await flush();
    expect(calls.history).toHaveBeenLastCalledWith('c2');
    expect(screen.getByTestId(`bl2.row.${ledger(3).id}`)).toBeOnTheScreen();
  });
});

describe('BL3 before you go', () => {
  it('reasons to tick; few people offers filters; Keep goes back; cancel opens the store page', async () => {
    await show(<CancelPlan />);
    await fireEvent.press(screen.getByTestId('bl3.reason.few'));
    expect(screen.getByTestId('bl3.reason.few').props.accessibilityState).toEqual({
      checked: true,
    });
    await fireEvent.press(screen.getByTestId('bl3.filters'));
    expect(mockRouter.push).toHaveBeenCalledWith('/filters');
    expect(screen.getByTestId('bl3.cancel')).toHaveTextContent('Cancel in the App Store');
    await fireEvent.press(screen.getByTestId('bl3.cancel'));
    expect(openURL).toHaveBeenCalledWith(STORE);
    await fireEvent.press(screen.getByTestId('bl3.keep'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('back from the store with the plan now ending: BL4', async () => {
    await show(<CancelPlan />);
    await fireEvent.press(screen.getByTestId('bl3.cancel'));
    calls.billing.mockResolvedValue(
      billing({
        banner: 'cancelled_ends_soon',
        subscription: subscription({ cancel_at_period_end: true }),
      }),
    );
    await act(async () => mockFocus.effect?.());
    await act(async () => mockFocus.effect?.());
    await flush();
    expect(mockRouter.replace).toHaveBeenCalledWith('/billing/changed');
  });

  it('a web plan cancels on the billing web app, hidden while its address is unset', async () => {
    calls.billing.mockResolvedValue(web());
    await show(<CancelPlan />);
    expect(screen.queryByTestId('bl3.cancel')).toBeNull();
    await screen.unmount();
    withWebApp(WEB);
    await show(<CancelPlan />);
    expect(screen.getByTestId('bl3.cancel')).toHaveTextContent('Cancel on the web');
    await fireEvent.press(screen.getByTestId('bl3.cancel'));
    expect(openURL).toHaveBeenCalledWith(WEB);
  });
});

describe('BL4 your plan is changing', () => {
  it('cancelled, switching down, or nothing changing', async () => {
    calls.billing.mockResolvedValue(
      billing({
        banner: 'cancelled_ends_soon',
        subscription: subscription({ cancel_at_period_end: true }),
      }),
    );
    await show(<PlanChanged />);
    expect(screen.getByTestId('bl4.cancelled')).toHaveTextContent(
      /You keep Premium until 2 January 2027/,
    );
    await screen.unmount();
    calls.billing.mockResolvedValue(
      billing({
        plan: 'gold',
        banner: 'switching_down',
        subscription: subscription({
          plan: 'gold',
          scheduled_plan: 'premium',
          scheduled_change_at: new Date(NOW + 5 * DAY).toISOString(),
        }),
      }),
    );
    await show(<PlanChanged />);
    expect(screen.getByTestId('bl4.switching')).toHaveTextContent(
      /You're switching to Premium.*You keep Gold until 28 December 2026/,
    );
    await screen.unmount();
    calls.billing.mockResolvedValue(billing());
    await show(<PlanChanged />);
    expect(screen.getByTestId('bl4.none')).toBeOnTheScreen();
  });
});

describe('BL5 payment did not go through', () => {
  const grace = (endsIn: number, over = {}) =>
    billing({
      banner: 'grace',
      subscription: subscription({
        status: 'grace',
        grace_ends_at: new Date(NOW + endsIn).toISOString(),
        ...over,
      }),
    });

  it("titled by day (1, 4, 6) with the plan's end; update in the store", async () => {
    calls.billing.mockResolvedValue(grace(7 * DAY));
    await show(<Grace />);
    expect(screen.getByTestId('bl5.one')).toHaveTextContent(
      /Your payment didn't go through.*You keep Premium until 30 December 2026/,
    );
    await fireEvent.press(screen.getByTestId('bl5.update'));
    expect(openURL).toHaveBeenCalledWith(STORE);
    await screen.unmount();
    calls.billing.mockResolvedValue(grace(4 * DAY));
    await show(<Grace />);
    expect(screen.getByTestId('bl5.four')).toBeOnTheScreen();
    await screen.unmount();
    calls.billing.mockResolvedValue(grace(DAY));
    await show(<Grace />);
    expect(screen.getByTestId('bl5.six')).toHaveTextContent(/Your plan ends soon/);
  });

  it('a web plan updates the card on the web, hidden while unset; not in grace says so', async () => {
    calls.billing.mockResolvedValue({
      ...grace(7 * DAY, { billed_via: 'flutterwave' }),
      store_manage_url: null,
    });
    await show(<Grace />);
    expect(screen.queryByTestId('bl5.update')).toBeNull();
    await screen.unmount();
    withWebApp(WEB);
    await show(<Grace />);
    expect(screen.getByTestId('bl5.update')).toHaveTextContent('Update card and retry');
    await screen.unmount();
    calls.billing.mockResolvedValue(billing());
    await show(<Grace />);
    expect(screen.getByTestId('bl5.none')).toBeOnTheScreen();
  });

  it('with the link-out off: a web plan gets no update link, plain words instead (P-1110)', async () => {
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    withWebApp(WEB);
    calls.billing.mockResolvedValue({
      ...grace(7 * DAY, { billed_via: 'flutterwave' }),
      store_manage_url: null,
    });
    await show(<Grace />);
    expect(screen.queryByTestId('bl5.update')).toBeNull();
    expect(screen.getByTestId('bl5.manageOnWeb')).toHaveTextContent(
      'Manage your payment on the 1minitman website.',
    );
    expect(openURL).not.toHaveBeenCalled();
  });
});

describe('BL7 the Premium trial', () => {
  it('the offer with its days; Start on the web only while the address is set', async () => {
    calls.trial.mockResolvedValue(eligibility({ eligible: true, reason: null, trial_days: 7 }));
    await show(<Trial />);
    expect(screen.getByTestId('bl7.offer')).toHaveTextContent(/Try Premium free for 7 days/);
    expect(screen.queryByTestId('bl7.start')).toBeNull();
    await screen.unmount();
    withWebApp(WEB);
    await show(<Trial />);
    await fireEvent.press(screen.getByTestId('bl7.start'));
    expect(openURL).toHaveBeenCalledWith(WEB);
    await screen.unmount();
    // An address that is not https is treated as not set.
    withWebApp('http://billing.example.test/');
    await show(<Trial />);
    expect(screen.queryByTestId('bl7.start')).toBeNull();
  });

  it('with the store purchase: Start free trial opens P5, never the web (P-1341)', async () => {
    mockStoreAvailable.mockReturnValue(true);
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    calls.trial.mockResolvedValue(eligibility({ eligible: true, reason: null, trial_days: 7 }));
    await show(<Trial />);
    expect(screen.queryByTestId('bl7.start.unavailable')).toBeNull();
    await fireEvent.press(screen.getByTestId('bl7.start'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/pay?plan=premium');
    expect(openURL).not.toHaveBeenCalled();
    mockStoreAvailable.mockReturnValue(false);
  });

  it('with the link-out off: no Start on the web, an honest line instead (P-1110)', async () => {
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    withWebApp(WEB);
    calls.trial.mockResolvedValue(eligibility({ eligible: true, reason: null, trial_days: 7 }));
    await show(<Trial />);
    expect(screen.queryByTestId('bl7.start')).toBeNull();
    expect(screen.getByTestId('bl7.start.unavailable')).toHaveTextContent(
      "Buying a plan isn't available in this app yet.",
    );
    expect(openURL).not.toHaveBeenCalled();
  });

  it('a web trial: its end, and Cancel trial through the API', async () => {
    calls.trial.mockResolvedValue(eligibility({ trial: runningTrial(3 * DAY) }));
    calls.billing.mockResolvedValue(billing({ plan: 'free', subscription: null }));
    calls.cancelTrial.mockResolvedValue(runningTrial(3 * DAY, { cancelled_at: 'now' }) as never);
    await show(<Trial />);
    expect(screen.getByTestId('bl7.started')).toHaveTextContent(
      /Your free trial ends on 26 December 2026/,
    );
    await fireEvent.press(screen.getByTestId('bl7.cancel'));
    await flush();
    expect(calls.cancelTrial).toHaveBeenCalledTimes(1);
    expect(openURL).not.toHaveBeenCalled();
  });

  it('P-1167: offline, Cancel trial is off and says why; nothing is sent', async () => {
    calls.trial.mockResolvedValue(eligibility({ trial: runningTrial(3 * DAY) }));
    calls.billing.mockResolvedValue(billing({ plan: 'free', subscription: null }));
    await show(<Trial />);
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('bl7.cancel')).toBeDisabled();
    expect(screen.getByTestId('bl7.offline')).toHaveTextContent(
      "You're offline. Check your connection and try again.",
    );
    await fireEvent.press(screen.getByTestId('bl7.cancel'));
    await flush();
    expect(calls.cancelTrial).not.toHaveBeenCalled();
    await act(async () => useNetworkStore.setState({ online: true }));
    expect(screen.getByTestId('bl7.cancel')).toBeEnabled();
    expect(screen.queryByTestId('bl7.offline')).toBeNull();
  });

  it('a store trial is cancelled in the store; the last day offers Keep Premium on the web', async () => {
    withWebApp(WEB);
    calls.trial.mockResolvedValue(eligibility({ trial: runningTrial(DAY / 2) }));
    calls.billing.mockResolvedValue(
      billing({ subscription: subscription({ status: 'trialing' }) }),
    );
    await show(<Trial />);
    expect(screen.getByTestId('bl7.lastDay')).toHaveTextContent(/ends tomorrow/);
    await fireEvent.press(screen.getByTestId('bl7.keep'));
    expect(openURL).toHaveBeenCalledWith(WEB);
    await fireEvent.press(screen.getByTestId('bl7.cancel'));
    expect(openURL).toHaveBeenLastCalledWith(STORE);
    expect(calls.cancelTrial).not.toHaveBeenCalled();
  });

  it('a store trial whose store link is not https opens nothing', async () => {
    calls.trial.mockResolvedValue(eligibility({ trial: runningTrial(3 * DAY) }));
    calls.billing.mockResolvedValue(
      billing({
        subscription: subscription({ status: 'trialing' }),
        store_manage_url: 'http://apps.example.test/subs',
      }),
    );
    await show(<Trial />);
    await fireEvent.press(screen.getByTestId('bl7.cancel'));
    expect(openURL).not.toHaveBeenCalled();
    expect(calls.cancelTrial).not.toHaveBeenCalled();
  });

  it('a refused cancel says why; cancelled says until when; nothing to show says so', async () => {
    calls.trial.mockResolvedValue(eligibility({ trial: runningTrial(3 * DAY) }));
    calls.billing.mockResolvedValue(billing({ plan: 'free', subscription: null }));
    calls.cancelTrial.mockRejectedValueOnce(problem('not_found', 404));
    await show(<Trial />);
    await fireEvent.press(screen.getByTestId('bl7.cancel'));
    await flush();
    expect(screen.getByTestId('bl7.error')).toBeOnTheScreen();
    await screen.unmount();
    calls.trial.mockResolvedValue(
      eligibility({ trial: runningTrial(3 * DAY, { cancelled_at: 'x' }) }),
    );
    await show(<Trial />);
    expect(screen.getByTestId('bl7.cancelled')).toHaveTextContent(/until 26 December 2026/);
    await screen.unmount();
    calls.trial.mockResolvedValue(eligibility());
    await show(<Trial />);
    expect(screen.getByTestId('bl7.none')).toBeOnTheScreen();
  });
});

describe('a failed read is never a reassuring state (P-1011, M18)', () => {
  const cases = [
    { name: 'BL5', ui: () => <Grace />, id: 'bl5', calm: 'bl5.none', read: () => calls.billing },
    {
      name: 'BL4',
      ui: () => <PlanChanged />,
      id: 'bl4',
      calm: 'bl4.none',
      read: () => calls.billing,
    },
    { name: 'BL7', ui: () => <Trial />, id: 'bl7', calm: 'bl7.none', read: () => calls.trial },
  ] as const;

  it.each(cases)(
    '$name: the reason and Retry, not its "all is well"; Retry reads again',
    async ({ ui, id, calm, read }) => {
      read().mockRejectedValueOnce(problem('dependency_unavailable', 503));
      await show(ui());
      expect(screen.getByTestId(`${id}.error`)).toBeOnTheScreen();
      expect(screen.queryByTestId(calm)).toBeNull();
      await fireEvent.press(screen.getByTestId(`${id}.error.retry`));
      await flush();
      expect(screen.queryByTestId(`${id}.error`)).toBeNull();
    },
  );

  it('BL3: where to cancel needs the plan; a failed read says so instead of dropping the link', async () => {
    calls.billing.mockRejectedValueOnce(problem('rate_limited', 429));
    await show(<CancelPlan />);
    expect(screen.getByTestId('bl3.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('bl3.cancel')).toBeNull();
    await fireEvent.press(screen.getByTestId('bl3.error.retry'));
    await flush();
    expect(screen.queryByTestId('bl3.error')).toBeNull();
    expect(screen.getByTestId('bl3.cancel')).toBeOnTheScreen();
  });
});

describe('BL1 on hold opens the store only over https (P-1011)', () => {
  it('a store link that is not https offers no action', async () => {
    calls.billing.mockResolvedValue(
      billing({
        banner: 'on_hold',
        subscription: subscription({ status: 'on_hold' }),
        store_manage_url: 'http://apps.example.test/account',
      }),
    );
    await show(<BillingHub />);
    expect(screen.getByTestId('bl1.notice.on_hold')).toBeOnTheScreen();
    expect(screen.queryByTestId('bl1.notice.action')).toBeNull();
    expect(openURL).not.toHaveBeenCalled();
  });
});

describe('payment screens are protected from capture (P-1044, STD-12 section 3.4)', () => {
  it.each([
    ['BL1', () => <BillingHub />],
    ['BL2', () => <BillingHistory />],
    ['BL3', () => <CancelPlan />],
    ['BL4', () => <PlanChanged />],
    ['BL5', () => <Grace />],
    ['BL7', () => <Trial />],
  ] as const)('%s', async (_name, ui) => {
    jest.mocked(usePreventScreenCapture).mockClear();
    await show(ui());
    expect(usePreventScreenCapture).toHaveBeenCalledWith(expect.stringMatching(/^payment:/));
  });
});
