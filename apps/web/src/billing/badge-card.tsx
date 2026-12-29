import { Button, Notice } from '@1minitman/ui-web';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { api } from '../lib/api';
import { attemptKey, badgeStateOf, type BadgeState } from '../lib/billing';
import { isHttpsUrl } from '../lib/billing-account';
import { t } from '../lib/i18n';
import { problemMessage } from '../lib/problem';
import { useOnRestoredFromCache } from '../lib/use-restored-from-cache';

// MOD-10-WEB-01a (P-0903; TRX-678): B9 on the web. The card reads `GET /v1/badge` and offers Pay
// only when a payment is due; otherwise one status line (coordinator, 23 Dec 2026). No amount is
// shown: the price is on Flutterwave's page (GAP-MOD06-12).

const STATUS_LINE: Record<Exclude<BadgeState, 'due'>, Parameters<typeof t>[0]> = {
  steps: 'web.billing.badge.steps',
  review: 'web.billing.badge.review',
  fix: 'web.billing.badge.fix',
  verified: 'web.billing.badge.verified',
  closed: 'web.billing.badge.closed',
};

const tabStore = () => (typeof sessionStorage === 'undefined' ? undefined : sessionStorage);

export const BadgeCard = () => {
  const overview = useQuery({
    queryKey: ['badge'],
    queryFn: async () => {
      const { data, error, response } = await api.GET('/v1/badge');
      if (!data) throw Object.assign(new Error('badge'), { error, status: response.status });
      return data;
    },
  });
  // P-1240 (TRX-1014): a second press before the button shows it is busy (a double click, Enter
  // twice) starts nothing. `isPending` is read on the next render, too late for the second press.
  const starting = useRef(false);
  const pay = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await api.POST('/v1/billing/flutterwave/checkout', {
        params: {
          header: { 'idempotency-key': attemptKey(tabStore(), () => crypto.randomUUID()) },
        },
        body: { product: 'black_badge' },
      });
      // Only an https link leaves the app (review of #874); anything else is a bad answer.
      if (data && isHttpsUrl(data.checkout_url)) return data;
      if (data) throw Object.assign(new Error('checkout'), { reason: 'bad_response', status: 200 });
      const reason = (error as { reason?: unknown } | undefined)?.reason;
      throw Object.assign(new Error('checkout'), {
        reason: typeof reason === 'string' ? reason : `http_${response.status}`,
        status: response.status,
      });
    },
    // Flutterwave's hosted page; it sends the member back to /billing/return.
    onSuccess: (started) => window.location.assign(started.checkout_url),
    // A refusal ends the attempt: Pay may be pressed again.
    onError: () => {
      starting.current = false;
    },
  });
  const start = () => {
    if (starting.current) return;
    starting.current = true;
    pay.mutate();
  };
  // P-1246 (TRX-1020): Back from the checkout can restore this page from the back-forward cache
  // with Pay still busy and the latch set; Pay is made ready again. The attempt key stays, so a
  // new press gets the same attempt.
  useOnRestoredFromCache(() => {
    starting.current = false;
    pay.reset();
  });

  const failure = pay.error as { reason?: string; status?: number } | null;
  const alreadyPaid = failure?.reason === 'already_paid';
  const state = overview.data ? badgeStateOf(overview.data) : undefined;

  return (
    <section aria-labelledby="badge-title" className="flex flex-col gap-3" data-testid="badge">
      <h2 id="badge-title" className="text-h3 font-bold">
        {t('web.billing.badge.title')}
      </h2>
      {overview.isError ? (
        <Notice tone="error" title={problemMessage({ status: 0, reason: 'no_connection' })} />
      ) : null}
      {state && state !== 'due' ? (
        <p className="text-fg-2" data-testid={`badge.${state}`}>
          {t(STATUS_LINE[state])}
        </p>
      ) : null}
      {state === 'due' && !alreadyPaid ? (
        <>
          <p className="text-fg-2" data-testid="badge.due">
            {t('web.billing.badge.due')}
          </p>
          <p className="text-caption text-fg-3">{t('web.billing.badge.priceAtCheckout')}</p>
          {failure ? (
            <Notice
              tone="error"
              title={problemMessage({
                status: failure.status ?? 0,
                reason: failure.reason ?? 'bad_response',
              })}
            />
          ) : null}
          <Button loading={pay.isPending || pay.isSuccess} data-testid="badge.pay" onClick={start}>
            {t('web.billing.badge.pay')}
          </Button>
        </>
      ) : null}
      {alreadyPaid ? (
        <div data-testid="badge.alreadyPaid">
          {/* P-1080 (TRX-856): the answer to Pay, so `live`. */}
          <Notice tone="info" live title={t('web.billing.badge.alreadyPaid')} />
        </div>
      ) : null}
    </section>
  );
};
