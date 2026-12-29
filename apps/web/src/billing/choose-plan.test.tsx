import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answer, pageShow, refusal, renderWithQueries } from '../test-support/render';
import { ChoosePlan } from './choose-plan';

// P-1243 (TRX-1017; REP-011): the plan offers (MOD-10-WEB-01b, P-0905) in jsdom, the API module
// mocked. Offered only to a member with no live plan; each plan's web price, what stands before
// it (the Black Badge, steps in the app) or Start, which opens one checkout per press with the
// plan's own Idempotency-Key and is busy while it waits.

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../lib/api', () => ({ api }));

const CHECKOUT = 'https://checkout.flutterwave.example/pay/plan';
const FREE = {
  plan: 'free',
  banner: 'none',
  subscription: null,
  payment_method: null,
  invoices: [],
};
const row = (code: 'premium' | 'gold', cents: number | null) => ({
  code,
  name_key: `plan.${code}`,
  tagline_key: null,
  key_perk_keys: [],
  prices:
    cents === null
      ? null
      : [{ provider: 'flutterwave', amount_usd_cents: cents, interval: 'month' }],
});
const READY = { held: false, steps: [{ step: 'pay', done: false }], next: 'pay' };
const NO_TRIAL = { eligible: false, trial_days: 0, reason: 'no_trial_price', trial: null };

/** Answers the reads by path; `upgrade` by the plan asked for. */
const reads = (over: {
  billing?: unknown;
  plans?: unknown;
  trial?: unknown;
  upgrade?: (plan: string) => Promise<unknown>;
}) =>
  api.GET.mockImplementation(
    (path: string, request?: { params?: { query?: { plan: string } } }) => {
      switch (path) {
        case '/v1/me/billing':
          return answer(200, over.billing ?? FREE);
        case '/v1/plans':
          return answer(200, over.plans ?? { plans: [row('premium', 250), row('gold', 975)] });
        case '/v1/billing/trial':
          return answer(200, over.trial ?? NO_TRIAL);
        case '/v1/upgrade':
          return over.upgrade
            ? over.upgrade(request?.params?.query?.plan ?? '')
            : answer(200, READY);
        default:
          return refusal(404, 'not_found');
      }
    },
  );

describe('ChoosePlan', () => {
  const assign = vi.fn();
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal('location', { ...window.location, assign });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    api.GET.mockReset();
    api.POST.mockReset();
    assign.mockReset();
  });

  it('a member with a live plan is offered nothing', async () => {
    reads({ billing: { ...FREE, plan: 'premium', subscription: { plan: 'premium' } } });
    const { container } = renderWithQueries(<ChoosePlan />);
    await waitFor(() => expect(api.GET).toHaveBeenCalledWith('/v1/me/billing'));
    expect(container).toBeEmptyDOMElement();
  });

  it('each plan with its web price; Start opens one checkout with the plan key, busy meanwhile', async () => {
    reads({});
    let open: (value: unknown) => void = () => undefined;
    api.POST.mockReturnValue(new Promise((resolve) => (open = resolve)));
    renderWithQueries(<ChoosePlan />);
    const gold = await screen.findByTestId('offer.gold');
    expect(within(gold).getByTestId('offer.gold.price')).toHaveTextContent('$9.75 a month');
    expect(screen.getByTestId('offer.premium.price')).toHaveTextContent('$2.50 a month');
    const start = await within(gold).findByRole('button', { name: 'Start Gold' });
    await userEvent.click(start);
    expect(api.POST).toHaveBeenCalledTimes(1);
    const [path, request] = api.POST.mock.calls[0] as [
      string,
      { body: unknown; params: { header: Record<string, string> } },
    ];
    expect(path).toBe('/v1/billing/flutterwave/subscription');
    expect(request.body).toEqual({ plan: 'gold' });
    const key = request.params.header['idempotency-key'];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionStorage.getItem('1minitman.billing.goldCheckoutKey')).toBe(key);
    await waitFor(() => expect(start).toHaveAttribute('aria-busy', 'true'));
    expect(start).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(start);
    expect(api.POST).toHaveBeenCalledTimes(1);
    open(await answer(200, { checkout_url: CHECKOUT, tx_ref: '1mm-ref-9' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CHECKOUT));
  });

  // P-1246 (TRX-1020): Back from the checkout may restore the page from the back-forward cache
  // with Start still busy; Start is ready again and a press asks for the same attempt.
  it('restored from the back-forward cache: Start is ready again and sends the same key', async () => {
    reads({});
    api.POST.mockReturnValue(answer(200, { checkout_url: CHECKOUT, tx_ref: '1mm-ref-9' }));
    renderWithQueries(<ChoosePlan />);
    const start = await screen.findByRole('button', { name: 'Start Gold' });
    await userEvent.click(start);
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CHECKOUT));
    expect(start).toHaveAttribute('aria-busy', 'true');
    // An ordinary page show changes nothing.
    act(() => pageShow(false));
    expect(start).toHaveAttribute('aria-busy', 'true');
    await userEvent.click(start);
    expect(api.POST).toHaveBeenCalledTimes(1);
    act(() => pageShow(true));
    await waitFor(() => expect(start).not.toHaveAttribute('aria-busy'));
    expect(start).not.toHaveAttribute('aria-disabled');
    await userEvent.click(start);
    await waitFor(() => expect(api.POST).toHaveBeenCalledTimes(2));
    const keys = api.POST.mock.calls.map(
      ([, request]) =>
        (request as { params: { header: Record<string, string> } }).params.header[
          'idempotency-key'
        ],
    );
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(sessionStorage.getItem('1minitman.billing.goldCheckoutKey')).toBe(keys[0]);
  });

  it('a plan with no web price says so and offers no Start', async () => {
    reads({ plans: { plans: [row('premium', null), row('gold', 975)] } });
    renderWithQueries(<ChoosePlan />);
    const premium = await screen.findByTestId('offer.premium');
    expect(within(premium).getByTestId('offer.premium.price')).toHaveTextContent(
      'Not available on the web yet',
    );
    await screen.findByRole('button', { name: 'Start Gold' });
    expect(within(premium).queryByRole('button')).toBeNull();
  });

  it('not verified (403 entitlement): the Black Badge first; steps left: listed, no Start', async () => {
    reads({
      upgrade: (plan) =>
        plan === 'gold'
          ? refusal(403, 'entitlement')
          : answer(200, {
              held: false,
              steps: [
                { step: 'career', done: false },
                { step: 'media', done: true },
                { step: 'pay', done: false },
              ],
              next: 'career',
            }),
    });
    renderWithQueries(<ChoosePlan />);
    expect(await screen.findByTestId('offer.gold.badgeFirst')).toHaveTextContent(
      "Get the Black Badge first. Plans open once you're verified.",
    );
    const steps = await screen.findByTestId('offer.premium.steps');
    expect(
      within(steps)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Your career']);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a plan already started elsewhere (409 subscription_exists) is said plainly', async () => {
    reads({});
    api.POST.mockReturnValue(refusal(409, 'subscription_exists'));
    renderWithQueries(<ChoosePlan />);
    await userEvent.click(await screen.findByRole('button', { name: 'Start Premium' }));
    expect(await screen.findByTestId('offer.premium.problem')).toHaveTextContent(
      'You already have a plan. See it above.',
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it('while a free trial runs, Premium is not offered here', async () => {
    reads({
      trial: {
        ...NO_TRIAL,
        trial: {
          id: '00000000-0000-4000-8000-0000000000f1',
          plan: 'premium',
          provider: 'flutterwave',
          started_at: '2026-12-28T00:00:00.000Z',
          ends_at: '2099-01-01T00:00:00.000Z',
          converted_at: null,
          cancelled_at: null,
        },
      },
    });
    renderWithQueries(<ChoosePlan />);
    await screen.findByTestId('offer.gold');
    await waitFor(() => expect(api.GET).toHaveBeenCalledWith('/v1/billing/trial'));
    await waitFor(() => expect(screen.queryByTestId('offer.premium')).toBeNull());
    expect(screen.getByTestId('offer.gold')).toBeInTheDocument();
  });
});
