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
  } = {},
) => {
  const links: PaymentLinkInput[] = [];
  const handedOff: [string, string][] = [];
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
  };
  const client: FlutterwaveClient = {
    environment: 'sandbox',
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
  };
  let n = 0;
  const checkout = createWebCheckout({
    store,
    flutterwave: () => (over.client === false ? null : client),
    webUrl: over.webUrl === undefined ? 'https://web.example/' : over.webUrl,
    newReference: () => `fw.ref${(n += 1)}`,
  });
  return { checkout, links, handedOff };
};

const reasonOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

describe('web checkout', () => {
  test('rule 2 (P-0593, GAP-MOD10-50): an app session is web_only on both web-only calls; a web session passes', async () => {
    const { checkout, links } = harness();
    const app = { ...caller, clientKind: 'app' as const };
    expect(await reasonOf(checkout.checkout(app))).toBe('web_only');
    expect(await reasonOf(checkout.subscribe(app, 'premium'))).toBe('web_only');
    expect(links).toEqual([]);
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
    accountStatus: { statusOf: () => Promise.resolve('active') },
  };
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
});
