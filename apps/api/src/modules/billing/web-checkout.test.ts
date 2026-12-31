import {
  flutterwavePaymentMethodRoute,
  flutterwaveSubscriptionCancelRoute,
  flutterwaveSubscriptionResumeRoute,
  flutterwaveSubscriptionChangeRoute,
} from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { describe, expect, test } from 'bun:test';
import {
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
  type FlutterwaveClient,
  type PaymentLinkInput,
  type VerifiedPayment,
} from '@1minitman/billing';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { createMemoryRateLimiter, createPolicyStore } from '../../platform/rate-limit';
import {
  createWebCheckout,
  mountWebBillingRoutes,
  type WebCheckout,
  type WebCheckoutStore,
} from './index';
import type { LivePlan, PlanChange } from './application/web-checkout';

// MOD-10-API-04a (P-0512): web checkout through Flutterwave without a database (a fake store and a
// fake Flutterwave client; no network, no vendor settings), and its routes over the real guards,
// rate limiter and idempotency store.

const MEMBER = '00000000-0000-7000-8000-0000000000a1';
const OTHER = '00000000-0000-7000-8000-0000000000b2';
const SESSION = '00000000-0000-7000-8000-0000000000c3';
const caller = { memberId: MEMBER, sessionId: SESSION, clientKind: 'web' as const };

type Facts = Awaited<ReturnType<WebCheckoutStore['facts']>>;

const harness = (
  over: {
    facts?: Partial<Facts>;
    prices?: Record<string, { priceId: string; amountUsdCents: number; providerProductId: string }>;
    applied?: 'succeeded' | 'failed' | null;
    verified?: Partial<VerifiedPayment> | null;
    client?: boolean;
    webUrl?: string | null;
    live?: Partial<LivePlan> | null;
    device?: string | null;
  } = {},
) => {
  const links: PaymentLinkInput[] = [];
  const handedOff: [string, string][] = [];
  const changes: PlanChange[] = [];
  const store: WebCheckoutStore = {
    facts: () =>
      Promise.resolve({
        email: 'member@example.test',
        verified: true,
        badgePaid: false,
        liveSubscription: false,
        ...over.facts,
      }),
    price: (code) =>
      Promise.resolve(
        (over.prices ?? {
          black_badge: { priceId: 'p-bb', amountUsdCents: 100, providerProductId: 'TBD:x' },
          premium_monthly: { priceId: 'p-pm', amountUsdCents: 250, providerProductId: '901' },
          gold_monthly: { priceId: 'p-gm', amountUsdCents: 975, providerProductId: 'TBD:gold' },
        })[code] ?? null,
      ),
    applied: () => Promise.resolve(over.applied ?? null),
    handOff: (ref, id) => {
      handedOff.push([ref, id]);
      return Promise.resolve();
    },
    livePlan: () =>
      Promise.resolve(
        over.live === null
          ? null
          : {
              id: 'sub-1',
              provider: 'flutterwave',
              plan: 'premium' as const,
              priceUsdCents: 250,
              flutterwaveActionable: true,
              status: 'active',
              periodStart: new Date('2026-12-01T00:00:00Z'),
              periodEnd: new Date('2026-12-31T00:00:00Z'),
              cancelAtPeriodEnd: false,
              scheduledPlan: null,
              ...over.live,
            },
      ),
    handOffChange: (change) => {
      changes.push(change);
      return Promise.resolve();
    },
    // The database's month arithmetic, as JS: one calendar month on, clamped to the month's end.
    nextRenewal: (at) => {
      const next = new Date(at);
      const day = next.getUTCDate();
      next.setUTCDate(1);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const last = new Date(
        Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0),
      ).getUTCDate();
      next.setUTCDate(Math.min(day, last));
      return Promise.resolve(next);
    },
    sessionDevice: (memberId, sessionId) =>
      Promise.resolve(
        memberId === MEMBER && sessionId === SESSION ? (over.device ?? null) : 'not-this-member',
      ),
  };
  const client: FlutterwaveClient = {
    environment: 'sandbox',
    // P-1292: the worker's recurring-charge calls; the API never makes them.
    verifyById: () => Promise.reject(new Error('not used')),
    subscriptionIdsOf: () => Promise.reject(new Error('not used')),
    chargeIdsOf: () => Promise.reject(new Error('not used')),
    createPaymentLink: (input) => {
      links.push(input);
      return Promise.resolve(`https://checkout.example/${input.txRef}`);
    },
    verifyByReference: (ref) =>
      Promise.resolve(
        over.verified === null
          ? null
          : ({
              id: '4242',
              txRef: ref,
              status: 'successful',
              amountUsdCents: 250,
              currency: 'USD',
              customerEmail: 'member@example.test',
              paymentType: 'card',
              card: null,
              memberId: MEMBER,
              priceId: 'p-pm',
              createdAt: null,
              ...over.verified,
            } as VerifiedPayment),
      ),
    subscriptionOf: () => Promise.resolve(null),
    cancelSubscription: () => Promise.reject(new Error('the API never cancels at Flutterwave')),
  };
  let n = 0;
  const checkout = createWebCheckout({
    store,
    flutterwave: () => (over.client === false ? null : client),
    webUrl: over.webUrl === undefined ? 'https://web.example/' : over.webUrl,
    newReference: () => `fw.ref${(n += 1)}`,
    // Ten of the period's thirty days used: the TRX-079 fixture.
    now: () => new Date('2026-12-11T00:00:00Z'),
  });
  return { checkout, links, handedOff, changes };
};

const reasonOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

describe('web checkout', () => {
  test('rule 2 (P-0593, GAP-MOD10-50): an app session is web_only on every web-only call, before any 503; a web session passes', async () => {
    const app = { ...caller, clientKind: 'app' as const };
    // With Flutterwave configured and without it: the app caller learns only that it is not web.
    for (const over of [{}, { client: false }]) {
      const { checkout, links, changes } = harness(over);
      expect(await reasonOf(checkout.checkout(app))).toBe('web_only');
      expect(await reasonOf(checkout.subscribe(app, 'premium'))).toBe('web_only');
      expect(await reasonOf(checkout.change(app, 'gold'))).toBe('web_only');
      expect(await reasonOf(checkout.cancel(app, ['other']))).toBe('web_only');
      expect(await reasonOf(checkout.retryRenewal(app))).toBe('web_only');
      expect(links).toEqual([]);
      expect(changes).toEqual([]);
    }
    const { checkout } = harness();
    expect(await reasonOf(checkout.checkout(caller))).toBe('ok');
    expect(await reasonOf(checkout.subscribe(caller, 'premium'))).toBe('ok');
  });

  test('the Black Badge: the hosted link carries our opaque reference, the price and the member', async () => {
    const { checkout, links } = harness();
    expect(await checkout.checkout(caller)).toEqual({
      checkout_url: 'https://checkout.example/fw.ref1',
      tx_ref: 'fw.ref1',
    });
    expect(links).toEqual([
      {
        txRef: 'fw.ref1',
        amountUsdCents: 100,
        redirectUrl: 'https://web.example/billing/return',
        customerEmail: 'member@example.test',
        memberId: MEMBER,
        priceId: 'p-bb',
      },
    ]);
    expect(await reasonOf(harness({ facts: { badgePaid: true } }).checkout.checkout(caller))).toBe(
      'already_paid',
    );
    // P-0535: the session's device travels in meta as purchase evidence, when it has one.
    const withDevice = harness({ device: '00000000-0000-7000-8000-0000000000d9' });
    await withDevice.checkout.checkout(caller);
    expect(withDevice.links[0]).toMatchObject({ deviceId: '00000000-0000-7000-8000-0000000000d9' });
    expect(await reasonOf(harness({ prices: {} }).checkout.checkout(caller))).toBe(
      'dependency_unavailable',
    );
  });

  test('a plan: verified only (rule 6), one live subscription (rule 5), a loaded payment plan', async () => {
    const { checkout, links } = harness();
    expect((await checkout.subscribe(caller, 'premium')).tx_ref).toBe('fw.ref1');
    expect(links[0]).toMatchObject({ amountUsdCents: 250, priceId: 'p-pm', paymentPlan: '901' });
    expect(
      await reasonOf(harness({ facts: { verified: false } }).checkout.subscribe(caller, 'premium')),
    ).toBe('verification_required');
    expect(
      await reasonOf(
        harness({ facts: { liveSubscription: true } }).checkout.subscribe(caller, 'premium'),
      ),
    ).toBe('subscription_exists');
    // GAP-MOD10-49: a payment plan the owner has not loaded.
    expect(await reasonOf(checkout.subscribe(caller, 'gold'))).toBe('dependency_unavailable');
  });

  test('rule 6 (P-0818): Gold, like Premium, needs a verified (Black Badge) member', async () => {
    const unverified = harness({ facts: { verified: false } }).checkout;
    for (const plan of ['premium', 'gold'] as const) {
      expect({ plan, reason: await reasonOf(unverified.subscribe(caller, plan)) }).toEqual({
        plan,
        reason: 'verification_required',
      });
    }
  });

  test('not configured, no web address, or no e-mail: refused before Flutterwave is asked', async () => {
    expect(await reasonOf(harness({ client: false }).checkout.checkout(caller))).toBe(
      'dependency_unavailable',
    );
    expect(await reasonOf(harness({ webUrl: null }).checkout.checkout(caller))).toBe(
      'dependency_unavailable',
    );
    expect(await reasonOf(harness({ facts: { email: null } }).checkout.checkout(caller))).toBe(
      'validation',
    );
    expect(await reasonOf(harness({ client: false }).checkout.status(MEMBER, 'fw.x'))).toBe(
      'dependency_unavailable',
    );
  });

  test('status: applied answers at once; a confirmed payment is handed to billing.sync; own only', async () => {
    expect(await harness({ applied: 'succeeded' }).checkout.status(MEMBER, 'fw.a')).toEqual({
      tx_ref: 'fw.a',
      status: 'succeeded',
    });
    const confirmed = harness();
    expect(await confirmed.checkout.status(MEMBER, 'fw.b')).toEqual({
      tx_ref: 'fw.b',
      status: 'pending',
    });
    expect(confirmed.handedOff).toEqual([['fw.b', '4242']]);
    const declined = harness({ verified: { status: 'failed' } });
    expect(await declined.checkout.status(MEMBER, 'fw.c')).toEqual({
      tx_ref: 'fw.c',
      status: 'failed',
    });
    expect(declined.handedOff).toEqual([]);
    expect(
      await harness({ verified: { status: 'pending' } }).checkout.status(MEMBER, 'fw.d'),
    ).toEqual({ tx_ref: 'fw.d', status: 'pending' });
    expect(await reasonOf(harness({ verified: null }).checkout.status(MEMBER, 'fw.e'))).toBe(
      'not_found',
    );
    // A failed attempt does not end it: a paid retry on the same reference is handed off.
    const retried = harness({ applied: 'failed' });
    expect(await retried.checkout.status(MEMBER, 'fw.g')).toEqual({
      tx_ref: 'fw.g',
      status: 'pending',
    });
    expect(retried.handedOff).toEqual([['fw.g', '4242']]);
    expect(
      await harness({ applied: 'failed', verified: { status: 'failed' } }).checkout.status(
        MEMBER,
        'fw.h',
      ),
    ).toEqual({ tx_ref: 'fw.h', status: 'failed' });
    const theirs = harness({ verified: { memberId: OTHER } });
    expect(await reasonOf(theirs.checkout.status(MEMBER, 'fw.f'))).toBe('not_found');
    expect(theirs.handedOff).toEqual([]);
  });
});

describe('changing a web plan (P-0516)', () => {
  const GOLD = {
    black_badge: { priceId: 'p-bb', amountUsdCents: 100, providerProductId: 'TBD:x' },
    premium_monthly: { priceId: 'p-pm', amountUsdCents: 250, providerProductId: '901' },
    gold_monthly: { priceId: 'p-gm', amountUsdCents: 975, providerProductId: '902' },
  };

  test('an upgrade is a checkout for the new plan whose first payment is the prorated amount: $9.75 − $1.67 = $8.08', async () => {
    const { checkout, links, changes } = harness({ prices: GOLD });
    expect(await checkout.change(caller, 'gold')).toEqual({
      kind: 'upgrade',
      checkout_url: 'https://checkout.example/fw.ref1',
      tx_ref: 'fw.ref1',
      due_usd_cents: 808,
      credit_usd_cents: 167,
      scheduled_plan: null,
      effective_at: null,
    });
    expect(links).toEqual([
      {
        txRef: 'fw.ref1',
        amountUsdCents: 808,
        redirectUrl: 'https://web.example/billing/return',
        customerEmail: 'member@example.test',
        memberId: MEMBER,
        priceId: 'p-gm',
        paymentPlan: '902',
        change: { kind: 'upgrade', fromSubscription: 'sub-1', amountDueUsdCents: 808 },
      },
    ]);
    expect(changes).toEqual([]);
    // A price at or below the unused credit leaves nothing to pay: refused, never started free.
    const cheap = harness({
      prices: {
        ...GOLD,
        gold_monthly: { priceId: 'p-gm', amountUsdCents: 100, providerProductId: '902' },
      },
    });
    expect(await reasonOf(cheap.checkout.change(caller, 'gold'))).toBe('validation');
    expect(cheap.links).toEqual([]);
    // The Gold payment plan not loaded yet: 503.
    expect(await reasonOf(harness().checkout.change(caller, 'gold'))).toBe(
      'dependency_unavailable',
    );
  });

  test('a downgrade is scheduled for the period end and handed to billing.sync; asking again answers the same', async () => {
    const gold = { plan: 'gold' as const, priceUsdCents: 975 };
    const { checkout, links, changes } = harness({ live: gold });
    const scheduled = {
      kind: 'downgrade',
      checkout_url: null,
      tx_ref: null,
      due_usd_cents: null,
      credit_usd_cents: null,
      scheduled_plan: 'premium',
      effective_at: '2026-12-31T00:00:00.000Z',
    } as const;
    expect(await checkout.change(caller, 'premium', 'key-1')).toEqual(scheduled);
    expect(changes).toEqual([
      {
        kind: 'downgrade',
        subscriptionId: 'sub-1',
        memberId: MEMBER,
        plan: 'premium',
        requestKey: 'key-1',
      },
    ]);
    expect(links).toEqual([]);
    const applied = harness({
      live: { ...gold, cancelAtPeriodEnd: true, scheduledPlan: 'premium' },
    });
    expect(await applied.checkout.change(caller, 'premium')).toEqual(scheduled);
    expect(applied.changes).toEqual([]);
    // Flutterwave named no subscription for the plan: nothing to stop (GAP-MOD10-56).
    expect(
      await reasonOf(
        harness({ live: { ...gold, flutterwaveActionable: false } }).checkout.change(
          caller,
          'premium',
        ),
      ),
    ).toBe('dependency_unavailable');
  });

  test('change refusals: none, store-billed, grace, ending, the same plan', async () => {
    const cases: [Parameters<typeof harness>[0], string][] = [
      [{ live: null }, 'not_found'],
      [{ live: { provider: 'app_store' } }, 'store_billed'],
      [{ live: { status: 'grace' } }, 'payment_declined'],
      [{ live: { cancelAtPeriodEnd: true } }, 'subscription_ending'],
      [{}, 'validation'],
    ];
    for (const [over, code] of cases) {
      const target = over?.live === undefined && code === 'validation' ? 'premium' : 'gold';
      expect(
        await reasonOf(harness({ prices: GOLD, ...over }).checkout.change(caller, target)),
      ).toBe(code);
    }
  });

  test('P-0885: the preview of an upgrade is the change at the same instant, $9.75 − $1.67 = $8.08, and starts nothing', async () => {
    const { checkout, links, changes } = harness({ prices: GOLD });
    const preview = await checkout.preview(caller, 'gold');
    expect(preview).toEqual({
      plan: 'gold',
      current_plan: 'premium',
      kind: 'upgrade',
      current_price_usd_cents: 250,
      new_price_usd_cents: 975,
      credit_usd_cents: 167,
      due_usd_cents: 808,
      as_of: '2026-12-11T00:00:00.000Z',
      next_renewal_at: '2027-01-11T00:00:00.000Z',
      effective_at: null,
    });
    expect([links, changes]).toEqual([[], []]);
    // The change then charges exactly what the preview said.
    const changed = await checkout.change(caller, 'gold');
    expect([changed.due_usd_cents, changed.credit_usd_cents]).toEqual([
      preview.due_usd_cents,
      preview.credit_usd_cents,
    ]);
  });

  test('P-0885: the preview of a downgrade has nothing due and takes effect at the period end; nothing is handed off', async () => {
    const gold = { plan: 'gold' as const, priceUsdCents: 975 };
    const { checkout, changes } = harness({ prices: GOLD, live: gold });
    const downgrade = {
      plan: 'premium',
      current_plan: 'gold',
      kind: 'downgrade',
      current_price_usd_cents: 975,
      new_price_usd_cents: 250,
      credit_usd_cents: null,
      due_usd_cents: null,
      as_of: '2026-12-11T00:00:00.000Z',
      next_renewal_at: null,
      effective_at: '2026-12-31T00:00:00.000Z',
    } as const;
    expect(await checkout.preview(caller, 'premium')).toEqual(downgrade);
    expect(changes).toEqual([]);
    // The downgrade already scheduled is previewed again; no price set is no price, not a 503.
    const scheduled = harness({
      prices: {},
      live: { ...gold, cancelAtPeriodEnd: true, scheduledPlan: 'premium' },
    });
    expect(await scheduled.checkout.preview(caller, 'premium')).toEqual({
      ...downgrade,
      new_price_usd_cents: null,
    });
  });

  test('P-0885: the preview refuses what the change refuses, in the same order', async () => {
    const cases: [Parameters<typeof harness>[0], 'premium' | 'gold', string][] = [
      [{ live: null }, 'gold', 'not_found'],
      [{ live: { provider: 'app_store' } }, 'gold', 'store_billed'],
      [{ live: { status: 'grace' } }, 'gold', 'payment_declined'],
      [{ live: { cancelAtPeriodEnd: true } }, 'gold', 'subscription_ending'],
      [{}, 'premium', 'validation'],
      // The Gold payment plan not loaded yet.
      [{ prices: {} }, 'gold', 'dependency_unavailable'],
      // A Gold price at or below the credit: nothing to pay.
      [
        {
          prices: {
            ...GOLD,
            gold_monthly: { priceId: 'p-gm', amountUsdCents: 100, providerProductId: '902' },
          },
        },
        'gold',
        'validation',
      ],
      [
        { live: { plan: 'gold', priceUsdCents: 975, flutterwaveActionable: false } },
        'premium',
        'dependency_unavailable',
      ],
      // The gates of `change` come first (coordinator, 23 Dec 2026).
      [{ client: false }, 'gold', 'dependency_unavailable'],
      [{ webUrl: null }, 'gold', 'dependency_unavailable'],
      [{ facts: { email: null } }, 'gold', 'validation'],
    ];
    for (const [over, plan, code] of cases) {
      const run = harness({ prices: GOLD, ...over });
      expect([plan, await reasonOf(run.checkout.preview(caller, plan))]).toEqual([plan, code]);
      expect(
        [plan, await reasonOf(run.checkout.change(caller, plan))],
        'change refuses the same',
      ).toEqual([plan, code]);
    }
    expect(
      await reasonOf(
        harness({ prices: GOLD }).checkout.preview({ ...caller, clientKind: 'app' }, 'gold'),
      ),
    ).toBe('web_only');
  });

  test('cancel is handed to billing.sync with the reasons once each; access to the period end', async () => {
    const { checkout, changes } = harness();
    expect(await checkout.cancel(caller, ['cost', 'few', 'cost'], 'key-1')).toEqual({
      cancel_at_period_end: true,
      ends_at: '2026-12-31T00:00:00.000Z',
    });
    expect(changes).toEqual([
      {
        kind: 'cancel',
        subscriptionId: 'sub-1',
        memberId: MEMBER,
        reasons: ['cost', 'few'],
        requestKey: 'key-1',
      },
    ]);
    // P-0875: cancelled already, the same answer and no new hand-off; a scheduled downgrade still
    // becomes a cancel.
    const cancelled = harness({ live: { cancelAtPeriodEnd: true, scheduledPlan: null } });
    expect(await cancelled.checkout.cancel(caller, ['cost'], 'key-2')).toEqual({
      cancel_at_period_end: true,
      ends_at: '2026-12-31T00:00:00.000Z',
    });
    expect(cancelled.changes).toEqual([]);
    const downgrading = harness({ live: { cancelAtPeriodEnd: true, scheduledPlan: 'premium' } });
    await downgrading.checkout.cancel(caller, ['cost'], 'key-3');
    expect(downgrading.changes).toEqual([
      expect.objectContaining({ kind: 'cancel', requestKey: 'key-3' }),
    ]);
    // In grace Flutterwave has stopped it already: our fallback id does not matter then.
    const grace = harness({ live: { status: 'grace', flutterwaveActionable: false } });
    expect(await reasonOf(grace.checkout.cancel(caller, []))).toBe('ok');
    const cases: [Parameters<typeof harness>[0], string][] = [
      [{ live: { flutterwaveActionable: false } }, 'dependency_unavailable'],
      [{ live: null }, 'not_found'],
      [{ live: { provider: 'google_play' } }, 'store_billed'],
      [{ client: false }, 'dependency_unavailable'],
    ];
    for (const [over, code] of cases) {
      expect(await reasonOf(harness(over).checkout.cancel(caller, ['other']))).toBe(code);
    }
  });

  // P-0935 (TRX-710, GAP-MOD10-115): the member's own undo, as an admin's resume (P-0875).
  test('resume undoes a cancel or a scheduled downgrade before the period ends, handed to billing.sync once per key', async () => {
    const cancelled = harness({ live: { cancelAtPeriodEnd: true, scheduledPlan: null } });
    expect(await cancelled.checkout.resume(caller, 'key-r1')).toEqual({
      undid: 'cancel',
      renews_at: '2026-12-31T00:00:00.000Z',
    });
    expect(cancelled.changes).toEqual([
      { kind: 'uncancel', subscriptionId: 'sub-1', memberId: MEMBER, requestKey: 'key-r1' },
    ]);
    const switching = harness({
      live: { plan: 'gold', cancelAtPeriodEnd: true, scheduledPlan: 'premium' },
    });
    expect((await switching.checkout.resume(caller, 'key-r2')).undid).toBe('downgrade');
    const cases: [Parameters<typeof harness>[0], string][] = [
      [{ live: {} }, 'illegal_state'],
      [{ live: { cancelAtPeriodEnd: true, status: 'paused' } }, 'illegal_state'],
      [
        { live: { cancelAtPeriodEnd: true, periodEnd: new Date('2026-12-10T00:00:00Z') } },
        'illegal_state',
      ],
      [
        { live: { cancelAtPeriodEnd: true, flutterwaveActionable: false } },
        'dependency_unavailable',
      ],
      [{ live: null }, 'not_found'],
      [{ live: { cancelAtPeriodEnd: true, provider: 'app_store' } }, 'store_billed'],
      [{ live: { cancelAtPeriodEnd: true }, client: false }, 'dependency_unavailable'],
    ];
    for (const [over, code] of cases) {
      const run = harness(over);
      expect([await reasonOf(run.checkout.resume(caller)), run.changes]).toEqual([code, []]);
    }
    expect(
      await reasonOf(
        harness({ live: { cancelAtPeriodEnd: true } }).checkout.resume({
          ...caller,
          clientKind: 'app',
        }),
      ),
    ).toBe('web_only');
  });

  test('a renewal retry is a checkout for the plan at its price, in grace only (GAP-MOD10-51, -58)', async () => {
    const { checkout, links } = harness({ live: { status: 'grace' } });
    expect(await checkout.retryRenewal(caller)).toEqual({
      checkout_url: 'https://checkout.example/fw.ref1',
      tx_ref: 'fw.ref1',
    });
    expect(links[0]).toMatchObject({
      amountUsdCents: 250,
      paymentPlan: '901',
      change: { kind: 'renewal', fromSubscription: 'sub-1', amountDueUsdCents: 250 },
    });
    expect(await reasonOf(harness().checkout.retryRenewal(caller))).toBe('not_in_grace');
    expect(
      await reasonOf(
        harness({ live: { status: 'grace', plan: 'gold' } }).checkout.retryRenewal(caller),
      ),
    ).toBe('dependency_unavailable');
  });
});

describe('routes', () => {
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good' || token === 'app'
            ? {
                memberId: MEMBER,
                sessionId: SESSION,
                clientKind: token === 'app' ? ('app' as const) : ('web' as const),
              }
            : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve(status) },
  };
  let status: 'active' | 'restricted' | 'suspended' | 'banned' = 'active';
  const appWith = async (checkout?: WebCheckout) => {
    const policies = createPolicyStore({
      load: () =>
        Promise.resolve(
          ['billing.checkout', 'billing.reads'].map((key) => ({
            key,
            scope: 'account' as const,
            maxRequests: key === 'billing.checkout' ? 3 : 60,
            windowSeconds: 3600,
            lockoutSeconds: null,
            algorithm: 'sliding_window' as const,
            isActive: true,
          })),
        ),
    } as never);
    await policies.reload();
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountWebBillingRoutes(v1, {
      guards: createMemberGuards(ports),
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      idempotency: createMemoryIdempotencyStore(),
      ...(checkout ? { checkout } : {}),
    });
    app.route('/', v1);
    return app;
  };
  const post = (
    app: Router,
    path: string,
    body: unknown,
    key: string | null = crypto.randomUUID(),
    token = 'good',
  ) =>
    app.request(`/v1/billing/flutterwave/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: JSON.stringify(body),
    });
  const reason = async (res: Response) => ((await res.json()) as { reason: string }).reason;

  describe('P-1245 (TRX-1019): restricted and suspended members', () => {
    const WRITES = [
      ['checkout', { product: 'black_badge' }],
      ['subscription', { plan: 'premium' }],
      ['subscription/change', { plan: 'gold' }],
      ['subscription/cancel', { reasons: ['met'] }],
      ['subscription/resume', {}],
      ['subscription/payment-method', {}],
    ] as const;
    const get = (app: Router, path: string) =>
      app.request(`/v1/billing/${path}`, { headers: { Authorization: 'Bearer good' } });
    const READS = ['flutterwave/verify?tx_ref=x', 'proration-preview?plan=gold'];
    const refused = async (res: Response) =>
      res.status === 403 && (await reason(res.clone())) === 'suspended';

    test('restricted: no billing route is newly refused (the guard lets every one through)', async () => {
      status = 'restricted';
      try {
        for (const [path, body] of WRITES) {
          const app = (await appWith(
            harness({ live: { status: 'active' } }).checkout,
          )) as unknown as Router;
          expect({ path, refused: await refused(await post(app, path, body)) }).toEqual({
            path,
            refused: false,
          });
        }
        const app = (await appWith(harness().checkout)) as unknown as Router;
        for (const path of READS) {
          expect({ path, refused: await refused(await get(app, path)) }).toEqual({
            path,
            refused: false,
          });
        }
      } finally {
        status = 'active';
      }
    });

    test('suspended: only cancel passes; every other web billing route is refused 403 suspended', async () => {
      status = 'suspended';
      try {
        for (const [path, body] of WRITES) {
          const app = (await appWith(
            harness({ live: { status: 'active' } }).checkout,
          )) as unknown as Router;
          expect({ path, refused: await refused(await post(app, path, body)) }).toEqual({
            path,
            refused: path !== 'subscription/cancel',
          });
        }
        const app = (await appWith(harness().checkout)) as unknown as Router;
        for (const path of READS) {
          expect({ path, refused: await refused(await get(app, path)) }).toEqual({
            path,
            refused: true,
          });
        }
      } finally {
        status = 'active';
      }
    });

    test('banned: cancel stays refused (positive control)', async () => {
      status = 'banned';
      try {
        const app = (await appWith(
          harness({ live: { status: 'active' } }).checkout,
        )) as unknown as Router;
        expect(await refused(await post(app, 'subscription/cancel', { reasons: ['met'] }))).toBe(
          true,
        );
      } finally {
        status = 'active';
      }
    });
  });

  test('checkout and subscription answer the hosted link; a retried key answers the first one', async () => {
    const { checkout } = harness();
    const app = (await appWith(checkout)) as unknown as Router;
    const key = crypto.randomUUID();
    const first = await post(app, 'checkout', { product: 'black_badge' }, key);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(await (await post(app, 'checkout', { product: 'black_badge' }, key)).json()).toEqual(
      body,
    );
    const plan = await post(app, 'subscription', { plan: 'premium' });
    expect(plan.status).toBe(200);
    // billing.checkout allows 3 in this test's policy, the replay included: the fourth is 429.
    expect((await post(app, 'subscription', { plan: 'premium' })).status).toBe(429);
  });

  test('rule 20 (P-0818): every web payment route needs an Idempotency-Key (400 idempotency_key_required)', async () => {
    for (const [path, body] of [
      ['checkout', { product: 'black_badge' }],
      ['subscription', { plan: 'premium' }],
      ['subscription/change', { plan: 'gold' }],
      ['subscription/cancel', { reasons: ['met'] }],
      ['subscription/resume', {}],
      ['subscription/payment-method', {}],
    ] as const) {
      const app = (await appWith(
        harness({ live: { status: 'grace' } }).checkout,
      )) as unknown as Router;
      const res = await post(app, path, body, null);
      expect({ path, status: res.status, reason: await reason(res) }).toEqual({
        path,
        status: 400,
        reason: 'idempotency_key_required',
      });
    }
  });

  test('rule 1 (P-0818): the Black Badge is never a plan: no route starts or changes a subscription to it', async () => {
    const app = (await appWith(
      harness({ live: { status: 'active' } }).checkout,
    )) as unknown as Router;
    for (const path of ['subscription', 'subscription/change']) {
      const res = await post(app, path, { plan: 'black_badge' });
      expect({ path, status: res.status }).toEqual({ path, status: 422 });
    }
  });

  test('refusals: web only, validation, unauthenticated, not configured', async () => {
    const app = (await appWith(harness().checkout)) as unknown as Router;
    // Rule 2 over HTTP: an app session's token is refused on each web-only route (P-0593).
    for (const [path, body] of [
      ['checkout', { product: 'black_badge' }],
      ['subscription', { plan: 'premium' }],
    ] as const) {
      const res = await post(app, path, body, crypto.randomUUID(), 'app');
      expect([res.status, await reason(res)]).toEqual([403, 'web_only']);
    }
    expect((await post(app, 'subscription', { plan: 'platinum' })).status).toBe(422);
    const anonymous = await app.request('/v1/billing/flutterwave/verify?tx_ref=fw.abcd');
    expect(anonymous.status).toBe(401);
    const none = (await appWith()) as unknown as Router;
    expect((await post(none, 'checkout', { product: 'black_badge' })).status).toBe(503);
  });

  test('P-0516 routes: change 200, cancel 202, payment-method 200; idempotent; store-billed is 409', async () => {
    const app = (await appWith(
      harness({ live: { status: 'grace' } }).checkout,
    )) as unknown as Router;
    const cancel = await post(app, 'subscription/cancel', { reasons: ['met'] });
    expect([cancel.status, await cancel.json()]).toEqual([
      202,
      { cancel_at_period_end: true, ends_at: '2026-12-31T00:00:00.000Z' },
    ]);
    const retry = await post(app, 'subscription/payment-method', {});
    expect(retry.status).toBe(200);
    expect((await post(app, 'subscription/cancel', { reasons: ['nope'] })).status).toBe(422);
    const store = (await appWith(
      harness({ live: { provider: 'app_store' } }).checkout,
    )) as unknown as Router;
    const res = await post(store, 'subscription/change', { plan: 'gold' });
    expect([res.status, await reason(res)]).toEqual([409, 'store_billed']);
    const gold = (await appWith(
      harness({ live: { plan: 'gold', priceUsdCents: 975 } }).checkout,
    )) as unknown as Router;
    const down = await post(gold, 'subscription/change', { plan: 'premium' });
    expect([down.status, ((await down.json()) as { kind: string }).kind]).toEqual([
      200,
      'downgrade',
    ]);
  });

  test('the status route; Flutterwave down is 502, not configured is 503', async () => {
    const app = (await appWith(harness().checkout)) as unknown as Router;
    const get = (a: Router) =>
      a.request('/v1/billing/flutterwave/verify?tx_ref=fw.abcd', {
        headers: { Authorization: 'Bearer good' },
      });
    const ok = await get(app);
    expect([ok.status, await ok.json()]).toEqual([200, { tx_ref: 'fw.abcd', status: 'pending' }]);
    const failing = (status: Error): WebCheckout => ({
      checkout: () => Promise.reject(status),
      subscribe: () => Promise.reject(status),
      status: () => Promise.reject(status),
      change: () => Promise.reject(status),
      cancel: () => Promise.reject(status),
      retryRenewal: () => Promise.reject(status),
      preview: () => Promise.reject(status),
      resume: () => Promise.reject(status),
    });
    const down = (await appWith(failing(new FlutterwaveQueryError(500)))) as unknown as Router;
    expect((await get(down)).status).toBe(502);
    const off = (await appWith(
      failing(new FlutterwaveUnavailableError('unset')),
    )) as unknown as Router;
    expect((await get(off)).status).toBe(503);
    const other = (await appWith(failing(new Error('boom')))) as unknown as Router;
    expect((await get(other)).status).toBe(500);
  });

  test('P-0885: the proration preview over HTTP: 200 with the amounts; 422, 404, 409, 401', async () => {
    const prices = {
      premium_monthly: { priceId: 'p-pm', amountUsdCents: 250, providerProductId: '901' },
      gold_monthly: { priceId: 'p-gm', amountUsdCents: 975, providerProductId: '902' },
    };
    const get = (a: Router, query: string, token: string | null = 'good') =>
      a.request(`/v1/billing/proration-preview${query}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    const app = (await appWith(harness({ prices }).checkout)) as unknown as Router;
    const ok = await get(app, '?plan=gold');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      kind: 'upgrade',
      credit_usd_cents: 167,
      due_usd_cents: 808,
      next_renewal_at: '2027-01-11T00:00:00.000Z',
    });
    expect((await get(app, '?plan=black_badge')).status).toBe(422);
    expect((await get(app, '')).status).toBe(422);
    expect((await get(app, '?plan=gold', null)).status).toBe(401);
    const none = (await appWith(harness({ prices, live: null }).checkout)) as unknown as Router;
    expect([(await get(none, '?plan=gold')).status]).toEqual([404]);
    const store = (await appWith(
      harness({ prices, live: { provider: 'app_store' } }).checkout,
    )) as unknown as Router;
    const refused = await get(store, '?plan=gold');
    expect([refused.status, await reason(refused)]).toEqual([409, 'store_billed']);
  });

  // MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): the three subscription routes against
  // their contracts, every declared status but 500 (the case above) and 429 (the checkout limit's
  // case above): each body parses as declared and each problem code is one declared for its
  // status. Fake Flutterwave only: no keys, no card or account data.
  describe('the subscription routes against their contracts (P-0603)', () => {
    const failingWith = (error: Error): WebCheckout => ({
      checkout: () => Promise.reject(error),
      subscribe: () => Promise.reject(error),
      status: () => Promise.reject(error),
      change: () => Promise.reject(error),
      cancel: () => Promise.reject(error),
      retryRenewal: () => Promise.reject(error),
      preview: () => Promise.reject(error),
      resume: () => Promise.reject(error),
    });
    // 'good' is a web session, 'app' an app session (refused as web_only, P-0593), null none.
    const headers = (token: 'good' | 'app' | null) => ({
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    });
    // Named `post` so the freeze scan reads it as a POST with its literal path (P-0603).
    const post = (
      app: Router,
      path: string,
      body: unknown,
      token: 'good' | 'app' | null = 'good',
    ) => app.request(path, { method: 'POST', headers: headers(token), body: JSON.stringify(body) });
    const with_ = async (over: Parameters<typeof harness>[0]) =>
      (await appWith(harness(over).checkout)) as unknown as Router;
    const unwired = async () => (await appWith()) as unknown as Router;

    test('POST /v1/billing/flutterwave/subscription/cancel: 202, 401, 403, 404, 409, 422, 503', async () => {
      const route = flutterwaveSubscriptionCancelRoute;
      const body = { reasons: ['met'] };
      const grace = await with_({ live: { status: 'grace' } });
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/cancel', body),
        202,
      );
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/cancel', body, null),
        401,
      );
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/cancel', body, 'app'),
        403,
      );
      await expectContract(
        route,
        await post(
          await with_({ live: null }),
          '/v1/billing/flutterwave/subscription/cancel',
          body,
        ),
        404,
      );
      await expectContract(
        route,
        await post(
          await with_({ live: { provider: 'app_store' } }),
          '/v1/billing/flutterwave/subscription/cancel',
          body,
        ),
        409,
      );
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/cancel', { reasons: ['nope'] }),
        422,
      );
      await expectContract(
        route,
        await post(
          await with_({ client: false }),
          '/v1/billing/flutterwave/subscription/cancel',
          body,
        ),
        503,
      );
      await expectContract(
        route,
        await post(await unwired(), '/v1/billing/flutterwave/subscription/cancel', body),
        503,
      );
    });

    test('POST /v1/billing/flutterwave/subscription/resume: 202, 401, 403, 404, 409, 503', async () => {
      const route = flutterwaveSubscriptionResumeRoute;
      const cancelled = await with_({ live: { cancelAtPeriodEnd: true } });
      const ok = await post(cancelled, '/v1/billing/flutterwave/subscription/resume', {});
      await expectContract(route, ok, 202);
      await expectContract(
        route,
        await post(cancelled, '/v1/billing/flutterwave/subscription/resume', {}, null),
        401,
      );
      await expectContract(
        route,
        await post(cancelled, '/v1/billing/flutterwave/subscription/resume', {}, 'app'),
        403,
      );
      await expectContract(
        route,
        await post(await with_({ live: null }), '/v1/billing/flutterwave/subscription/resume', {}),
        404,
      );
      await expectContract(
        route,
        await post(await with_({ live: {} }), '/v1/billing/flutterwave/subscription/resume', {}),
        409,
      );
      await expectContract(
        route,
        await post(
          await with_({ live: { cancelAtPeriodEnd: true, provider: 'app_store' } }),
          '/v1/billing/flutterwave/subscription/resume',
          {},
        ),
        409,
      );
      await expectContract(
        route,
        await post(await unwired(), '/v1/billing/flutterwave/subscription/resume', {}),
        503,
      );
    });

    test('POST /v1/billing/flutterwave/subscription/change: 200, 401, 402, 403, 404, 409, 422, 502, 503', async () => {
      const route = flutterwaveSubscriptionChangeRoute;
      const gold = await with_({ live: { plan: 'gold', priceUsdCents: 975 } });
      await expectContract(
        route,
        await post(gold, '/v1/billing/flutterwave/subscription/change', { plan: 'premium' }),
        200,
      );
      await expectContract(
        route,
        await post(gold, '/v1/billing/flutterwave/subscription/change', { plan: 'premium' }, null),
        401,
      );
      await expectContract(
        route,
        await post(
          await with_({ live: { status: 'grace' } }),
          '/v1/billing/flutterwave/subscription/change',
          { plan: 'gold' },
        ),
        402,
      );
      await expectContract(
        route,
        await post(gold, '/v1/billing/flutterwave/subscription/change', { plan: 'premium' }, 'app'),
        403,
      );
      await expectContract(
        route,
        await post(await with_({ live: null }), '/v1/billing/flutterwave/subscription/change', {
          plan: 'gold',
        }),
        404,
      );
      await expectContract(
        route,
        await post(
          await with_({ live: { provider: 'app_store' } }),
          '/v1/billing/flutterwave/subscription/change',
          { plan: 'gold' },
        ),
        409,
      );
      await expectContract(
        route,
        await post(gold, '/v1/billing/flutterwave/subscription/change', { plan: 'platinum' }),
        422,
      );
      await expectContract(
        route,
        await post(
          (await appWith(failingWith(new FlutterwaveQueryError(500)))) as unknown as Router,
          '/v1/billing/flutterwave/subscription/change',
          { plan: 'gold' },
        ),
        502,
      );
      await expectContract(
        route,
        await post(await with_({ client: false }), '/v1/billing/flutterwave/subscription/change', {
          plan: 'gold',
        }),
        503,
      );
    });

    test('POST /v1/billing/flutterwave/subscription/payment-method: 200, 401, 403, 404, 409, 502, 503', async () => {
      const route = flutterwavePaymentMethodRoute;
      const grace = await with_({ live: { status: 'grace' } });
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/payment-method', {}),
        200,
      );
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/payment-method', {}, null),
        401,
      );
      await expectContract(
        route,
        await post(grace, '/v1/billing/flutterwave/subscription/payment-method', {}, 'app'),
        403,
      );
      await expectContract(
        route,
        await post(
          await with_({ live: null }),
          '/v1/billing/flutterwave/subscription/payment-method',
          {},
        ),
        404,
      );
      await expectContract(
        route,
        await post(await with_({}), '/v1/billing/flutterwave/subscription/payment-method', {}),
        409,
      );
      await expectContract(
        route,
        await post(
          (await appWith(failingWith(new FlutterwaveQueryError(500)))) as unknown as Router,
          '/v1/billing/flutterwave/subscription/payment-method',
          {},
        ),
        502,
      );
      await expectContract(
        route,
        await post(
          await with_({ client: false }),
          '/v1/billing/flutterwave/subscription/payment-method',
          {},
        ),
        503,
      );
    });
  });
});
