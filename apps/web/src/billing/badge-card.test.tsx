import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answer, pageShow, refusal, renderWithQueries } from '../test-support/render';
import { BadgeCard } from './badge-card';

// P-1243 (TRX-1017; REP-011): the Black Badge card (MOD-10-WEB-01a, P-0903) in jsdom, the API
// module mocked. Pay only when a payment is due; one checkout request per press, with the tab's
// Idempotency-Key; the button busy while it waits; already paid and a bad answer said plainly.

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../lib/api', () => ({ api }));

const CHECKOUT = 'https://checkout.flutterwave.example/pay/abc';
const overview = (status: string, current_step: string) => ({
  application: { status, current_step },
  price: null,
  pending_action: null,
});
const DUE = overview('draft', 'pay');
const pay = () => screen.findByRole('button', { name: 'Pay for the Black Badge' });

describe('BadgeCard', () => {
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

  it('a payment due: Pay starts one checkout with the tab key, busy until it answers', async () => {
    api.GET.mockReturnValue(answer(200, DUE));
    let open: (value: unknown) => void = () => undefined;
    api.POST.mockReturnValue(new Promise((resolve) => (open = resolve)));
    renderWithQueries(<BadgeCard />);
    const button = await pay();
    expect(screen.getByText("You'll see the price before you pay.")).toBeInTheDocument();
    await userEvent.click(button);
    expect(api.POST).toHaveBeenCalledTimes(1);
    const [path, request] = api.POST.mock.calls[0] as [
      string,
      { body: unknown; params: { header: Record<string, string> } },
    ];
    expect(path).toBe('/v1/billing/flutterwave/checkout');
    expect(request).toMatchObject({ body: { product: 'black_badge' } });
    const key = request.params.header['idempotency-key'];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionStorage.getItem('1minitman.billing.badgeCheckoutKey')).toBe(key);
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'true'));
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // A press while it waits sends nothing more.
    await userEvent.click(button);
    expect(api.POST).toHaveBeenCalledTimes(1);
    open(await answer(200, { checkout_url: CHECKOUT, tx_ref: '1mm-ref-1' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CHECKOUT));
    // Still busy while the browser leaves for the checkout.
    expect(button).toHaveAttribute('aria-busy', 'true');
  });

  // P-1246 (TRX-1020): Back from the checkout may restore the page from the back-forward cache
  // with Pay still busy; Pay is ready again and a press asks for the same attempt.
  it('restored from the back-forward cache: Pay is ready again and sends the same key', async () => {
    api.GET.mockReturnValue(answer(200, DUE));
    api.POST.mockReturnValue(answer(200, { checkout_url: CHECKOUT, tx_ref: '1mm-ref-1' }));
    renderWithQueries(<BadgeCard />);
    const button = await pay();
    await userEvent.click(button);
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CHECKOUT));
    expect(button).toHaveAttribute('aria-busy', 'true');
    // An ordinary page show changes nothing.
    act(() => pageShow(false));
    expect(button).toHaveAttribute('aria-busy', 'true');
    await userEvent.click(button);
    expect(api.POST).toHaveBeenCalledTimes(1);
    act(() => pageShow(true));
    await waitFor(() => expect(button).not.toHaveAttribute('aria-busy'));
    expect(button).not.toHaveAttribute('aria-disabled');
    await userEvent.click(button);
    await waitFor(() => expect(api.POST).toHaveBeenCalledTimes(2));
    const keys = api.POST.mock.calls.map(
      ([, request]) =>
        (request as { params: { header: Record<string, string> } }).params.header[
          'idempotency-key'
        ],
    );
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it.each([
    ['no application yet', null, 'Finish the Black Badge steps in the 1minitman app first.'],
    [
      'steps left',
      overview('draft', 'media'),
      'Finish the Black Badge steps in the 1minitman app first.',
    ],
    [
      'in review',
      overview('in_review', 'pay'),
      "Your Black Badge is with our team. We'll let you know in the app.",
    ],
    ['verified', overview('approved', 'pay'), 'You have the Black Badge.'],
  ])('no payment due (%s): one status line, no Pay', async (_name, body, line) => {
    api.GET.mockReturnValue(
      answer(200, body ?? { application: null, price: null, pending_action: null }),
    );
    renderWithQueries(<BadgeCard />);
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('already paid (409) is said plainly and Pay goes', async () => {
    api.GET.mockReturnValue(answer(200, DUE));
    api.POST.mockReturnValue(refusal(409, 'already_paid'));
    renderWithQueries(<BadgeCard />);
    await userEvent.click(await pay());
    expect(
      await screen.findByText('Your Black Badge is paid. Finish it in the 1minitman app.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a refusal keeps Pay; pressing again sends the same key (one attempt)', async () => {
    api.GET.mockReturnValue(answer(200, DUE));
    api.POST.mockReturnValue(refusal(503, 'dependency_unavailable'));
    renderWithQueries(<BadgeCard />);
    await userEvent.click(await pay());
    await waitFor(() => expect(screen.getByRole('button')).not.toHaveAttribute('aria-busy'));
    await userEvent.click(screen.getByRole('button', { name: 'Pay for the Black Badge' }));
    await waitFor(() => expect(api.POST).toHaveBeenCalledTimes(2));
    const keys = api.POST.mock.calls.map(
      ([, request]) =>
        (request as { params: { header: Record<string, string> } }).params.header[
          'idempotency-key'
        ],
    );
    expect(keys[1]).toBe(keys[0]);
    expect(assign).not.toHaveBeenCalled();
  });

  it('a checkout link that is not https never leaves the app', async () => {
    api.GET.mockReturnValue(answer(200, DUE));
    api.POST.mockReturnValue(
      answer(200, { checkout_url: 'http://insecure.example/pay', tx_ref: 'x' }),
    );
    renderWithQueries(<BadgeCard />);
    await userEvent.click(await pay());
    await waitFor(() => expect(screen.getByRole('button')).not.toHaveAttribute('aria-busy'));
    expect(assign).not.toHaveBeenCalled();
  });

  it('a failed read says the API could not be reached', async () => {
    api.GET.mockReturnValue(refusal(500, 'internal'));
    renderWithQueries(<BadgeCard />);
    expect(
      await screen.findByText("You're offline. Check your connection and try again."),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
