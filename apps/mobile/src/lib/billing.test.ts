import {
  canCancel,
  createBillingCalls,
  graceDay,
  graceStage,
  httpsOnly,
  isStoreBilled,
  knownBanner,
  longDate,
  manageUrl,
  money,
  trialStage,
  type BillingClient,
} from './billing';
import {
  DAY,
  NOW,
  billing,
  eligibility,
  ledger,
  runningTrial,
  subscription,
} from './billing.test-support';
import { reportError } from './sentry';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// MOD-10-MOB-03 (P-0899, P-0908): billing calls and the rules the screens follow.
const WEB = 'https://billing.example.test';

test('calls: billing, history by cursor, the receipt link, trial and its cancel', async () => {
  const client = {
    GET: jest.fn(async (path: string) => ({
      data: path.endsWith('history')
        ? { items: [ledger(1)], next_cursor: null, prev_cursor: null, has_more: false }
        : path.endsWith('pdf')
          ? { url: 'https://files.example.test/r.pdf', expires_at: new Date(NOW).toISOString() }
          : path.endsWith('trial')
            ? eligibility()
            : billing(),
    })),
    POST: jest.fn(async () => ({
      data: runningTrial(DAY, { cancelled_at: '2026-12-23T12:00:00.000Z' }),
    })),
  };
  const calls = createBillingCalls(client as unknown as BillingClient);
  await expect(calls.billing()).resolves.toEqual(billing());
  expect(client.GET).toHaveBeenLastCalledWith('/v1/me/billing');
  await calls.history('c2');
  expect(client.GET).toHaveBeenLastCalledWith('/v1/me/billing/history', {
    params: { query: { cursor: 'c2' } },
  });
  await calls.history();
  expect(client.GET).toHaveBeenLastCalledWith('/v1/me/billing/history', {});
  await expect(calls.invoicePdf('0190f0f0-0000-7000-8000-0000000c0001')).resolves.toBe(
    'https://files.example.test/r.pdf',
  );
  expect(client.GET).toHaveBeenLastCalledWith('/v1/me/invoices/{id}/pdf', {
    params: { path: { id: '0190f0f0-0000-7000-8000-0000000c0001' } },
  });
  await calls.trial();
  expect(client.GET).toHaveBeenLastCalledWith('/v1/billing/trial');
  await calls.cancelTrial();
  expect(client.POST).toHaveBeenLastCalledWith('/v1/billing/trial/cancel');
});

test('where a plan is changed: the store page, or the web app when its address is set', () => {
  expect(isStoreBilled(subscription())).toBe(true);
  expect(isStoreBilled(subscription({ billed_via: 'flutterwave' }))).toBe(false);
  expect(isStoreBilled(null)).toBe(false);
  expect(manageUrl(billing(), WEB)).toBe('https://apps.example.test/account/subscriptions');
  const web = billing({
    subscription: subscription({ billed_via: 'flutterwave' }),
    store_manage_url: null,
  });
  expect(manageUrl(web, WEB)).toBe(WEB);
  expect(manageUrl(web, null)).toBeNull();
  expect(manageUrl(billing({ subscription: null }), WEB)).toBeNull();
  // A store plan is never sent to the web app, even with no store link known.
  expect(manageUrl(billing({ store_manage_url: null }), WEB)).toBeNull();
});

test('a Google Play plan is a store plan: changed in the store, never on the web', () => {
  const play = subscription({ billed_via: 'google_play' });
  expect(isStoreBilled(play)).toBe(true);
  expect(
    manageUrl(
      billing({
        subscription: play,
        store_manage_url: 'https://play.example.test/store/account/subscriptions',
      }),
      WEB,
    ),
  ).toBe('https://play.example.test/store/account/subscriptions');
  expect(manageUrl(billing({ subscription: play, store_manage_url: null }), WEB)).toBeNull();
});

test('only an https address is opened; any other is treated as not known', () => {
  expect(httpsOnly('https://billing.example.test/')).toBe('https://billing.example.test/');
  for (const url of [
    'http://billing.example.test/',
    'javascript:alert(1)',
    'not a url',
    '',
    null,
  ]) {
    expect(httpsOnly(url)).toBeNull();
  }
  expect(manageUrl(billing({ store_manage_url: 'http://apps.example.test/subs' }), WEB)).toBeNull();
  const web = billing({
    subscription: subscription({ billed_via: 'flutterwave' }),
    store_manage_url: null,
  });
  expect(manageUrl(web, 'http://billing.example.test/')).toBeNull();
});

test('a plan can be cancelled while live and not already ending', () => {
  expect(canCancel(subscription())).toBe(true);
  expect(canCancel(subscription({ status: 'trialing' }))).toBe(true);
  expect(canCancel(subscription({ cancel_at_period_end: true }))).toBe(false);
  expect(canCancel(subscription({ status: 'grace' }))).toBe(false);
  expect(canCancel(null)).toBe(false);
});

test("grace: the day since it began, and the board's titles for days 1, 4 and 6", () => {
  const inGrace = (endsIn: number) =>
    subscription({ status: 'grace', grace_ends_at: new Date(NOW + endsIn).toISOString() });
  expect(graceDay(inGrace(7 * DAY), 7, NOW)).toBe(1);
  expect(graceDay(inGrace(4 * DAY), 7, NOW)).toBe(4);
  expect(graceDay(inGrace(DAY / 2), 7, NOW)).toBe(7);
  expect(graceDay(inGrace(-DAY), 7, NOW)).toBe(7);
  expect(graceDay(subscription(), 7, NOW)).toBeNull();
  expect([1, 3, 4, 5, 6, 7].map(graceStage)).toEqual(['one', 'one', 'four', 'four', 'six', 'six']);
  expect(graceStage(null)).toBeNull();
});

test('trial stages: the offer, running, its last day, cancelled; nothing otherwise', () => {
  expect(trialStage(eligibility({ eligible: true, reason: null }), NOW)).toBe('offer');
  expect(trialStage(eligibility(), NOW)).toBeNull();
  expect(trialStage(undefined, NOW)).toBeNull();
  expect(trialStage(eligibility({ trial: runningTrial(3 * DAY) }), NOW)).toBe('started');
  expect(trialStage(eligibility({ trial: runningTrial(DAY) }), NOW)).toBe('lastDay');
  expect(
    trialStage(eligibility({ trial: runningTrial(3 * DAY, { cancelled_at: 'x' }) }), NOW),
  ).toBe('cancelled');
  // Over, or became the plan: nothing to show (the offer is gone too).
  expect(trialStage(eligibility({ trial: runningTrial(-DAY) }), NOW)).toBeNull();
  expect(
    trialStage(eligibility({ trial: runningTrial(3 * DAY, { converted_at: 'x' }) }), NOW),
  ).toBeNull();
});

test('dates in the member language; US-dollar amounts in the brand format in every language (P-1373)', () => {
  expect(longDate('2026-12-28T12:00:00.000Z', 'en')).toBe('28 December 2026');
  expect(money(1299, 'en')).toBe('$12.99');
  expect(money(-500, 'en')).toBe('-$5.00');
  expect(money(100000, 'fr')).toBe('$1,000.00');
  expect(money(123456, 'pcm')).toBe('$1,234.56');
});

test('a banner the app does not know is logged and shows nothing; a known one is itself (P-0908)', async () => {
  expect(knownBanner('grace')).toBe('grace');
  expect(reportError).not.toHaveBeenCalled();
  expect(knownBanner('paused_by_store')).toBeNull();
  expect(reportError).toHaveBeenCalledTimes(1);
  // The read itself does not fail on it.
  const client = {
    GET: jest.fn(async () => ({ data: billing({ banner: 'paused_by_store' }) })),
    POST: jest.fn(),
  };
  await expect(
    createBillingCalls(client as unknown as BillingClient).billing(),
  ).resolves.toMatchObject({
    banner: 'paused_by_store',
  });
});
