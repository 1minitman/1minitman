import { Button, Notice, Spinner } from '@1minitman/ui-web';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { attemptKey } from '../lib/billing';
import { dayOf, isHttpsUrl } from '../lib/billing-account';
import { SETTLE_EVERY_MS, SETTLE_FOR_MS } from '../lib/billing-manage';
import { trialLive, trialRefusalKey, trialStageOf, type MemberTrial } from '../lib/billing-trial';
import { t } from '../lib/i18n';
import { ApiError, call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';
import { tabStore } from './choose-plan';
import { billingQuery } from './plan-card';
import { trialQuery } from './trial-query';

// MOD-10 B11/BL7 on the web (P-0920; TRX-695): the Premium free trial, behind
// `payments.flutterwave_web` (home), above the plan offers. Offer (start, no card), Started and the
// last day (by the member's clock), Cancel (Premium stays until `ends_at`), and Keep Premium, which
// is P-0905's Start: the member is told first that they are charged today and the free days end
// (coordinator, 24 Dec 2026). The copy is mobile's BL7 (`billing.trial.*`) where it fits.

const Refusal = ({ problem, testId }: { problem: ApiProblem; testId: string }) => {
  const key = trialRefusalKey(problem.reason);
  return (
    <div data-testid={testId}>
      <Notice tone="error" title={key ? t(key) : problemMessage(problem)} />
    </div>
  );
};

export const TrialCard = () => {
  const queryClient = useQueryClient();
  const trial = useQuery(trialQuery);
  // The member's clock, for the last-day line (coordinator, Q4); a minute is fine for a date line.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // After the 202, the trial and BL1 are read again until Premium shows (as P-0907's settle).
  const [settleUntil, setSettleUntil] = useState<number | null>(null);
  const live = trialLive(trial.data?.trial, now);
  useEffect(() => {
    if (settleUntil === null || live) return undefined;
    const timer = setInterval(() => {
      if (Date.now() >= settleUntil) {
        setSettleUntil(null);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: trialQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: billingQuery.queryKey });
    }, SETTLE_EVERY_MS);
    return () => clearInterval(timer);
  }, [settleUntil, live, queryClient]);

  const start = useMutation({
    mutationFn: () => call(api.POST('/v1/billing/trial/start')),
    onSuccess: () => {
      // Read at once, so the plan offers drop Premium now; then until Premium shows.
      void queryClient.invalidateQueries({ queryKey: trialQuery.queryKey });
      setSettleUntil(Date.now() + SETTLE_FOR_MS);
    },
  });
  const cancel = useMutation({
    mutationFn: () => call(api.POST('/v1/billing/trial/cancel')) as Promise<MemberTrial>,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: trialQuery.queryKey }),
  });
  const keep = useMutation({
    mutationFn: async () => {
      const started = await call(
        api.POST('/v1/billing/flutterwave/subscription', {
          params: {
            header: {
              'idempotency-key': attemptKey(tabStore(), () => crypto.randomUUID(), 'premium'),
            },
          },
          body: { plan: 'premium' },
        }),
      );
      // Only an https link leaves the app (P-0904).
      if (!isHttpsUrl(started.checkout_url)) {
        throw new ApiError({ status: 200, reason: 'bad_response' });
      }
      return started.checkout_url;
    },
    onSuccess: (url) => window.location.assign(url),
  });

  const stage = trialStageOf(trial.data, now);
  // Just started: the 202's dates until the trial reads back.
  const endsAt = trial.data?.trial?.ends_at ?? start.data?.ends_at ?? null;
  if (trial.isPending) return null;
  // The trial is optional: a refusal hides it; only an outage (no answer, or 5xx) is shown.
  const failed = trial.isError ? problemOf(trial.error) : null;
  if (failed && failed.status !== 0 && failed.status < 500) return null;
  if (failed) {
    return (
      <section aria-labelledby="trial-title" className="flex flex-col gap-3" data-testid="trial">
        <h2 id="trial-title" className="text-h3 font-bold">
          {t('billing.trial.title')}
        </h2>
        <Notice tone="error" title={problemMessage(failed)} />
      </section>
    );
  }
  if (stage === null && !start.data) return null;
  const running = start.data && !live ? 'started' : stage;

  return (
    <section aria-labelledby="trial-title" className="flex flex-col gap-3" data-testid="trial">
      <h2 id="trial-title" className="text-h3 font-bold">
        {t('billing.trial.title')}
      </h2>

      {running === 'offer' ? (
        <div className="flex flex-col gap-2" data-testid="trial.offer">
          <p className="text-body font-bold">
            {t('billing.trial.offerDays', { days: trial.data!.trial_days })}
          </p>
          <p className="text-fg-2">{t('billing.trial.offerBody')}</p>
          {start.error ? <Refusal problem={problemOf(start.error)} testId="trial.problem" /> : null}
          <Button
            loading={start.isPending}
            data-testid="trial.start"
            onClick={() => start.mutate()}
          >
            {t('web.billing.trial.start')}
          </Button>
        </div>
      ) : null}

      {running === 'started' || running === 'lastDay' || running === 'cancelled' ? (
        <div className="flex flex-col gap-2" data-testid={`trial.${running}`}>
          {start.isPending || (start.data && !live) ? <Spinner /> : null}
          <p className="text-body" data-testid="trial.ends">
            {running === 'cancelled'
              ? t('billing.trial.cancelled', { date: endsAt ? dayOf(endsAt) : '' })
              : running === 'lastDay'
                ? t('billing.trial.lastDay')
                : t('billing.trial.endsOn', { date: endsAt ? dayOf(endsAt) : '' })}
          </p>
          <p className="text-body-sm text-fg-2" data-testid="trial.keepNote">
            {t('web.billing.trial.keepNote')}
          </p>
          {keep.error ? (
            <Refusal problem={problemOf(keep.error)} testId="trial.keepProblem" />
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              loading={keep.isPending || keep.isSuccess}
              data-testid="trial.keep"
              onClick={() => keep.mutate()}
            >
              {t('web.billing.trial.keep')}
            </Button>
            {running !== 'cancelled' && live ? (
              <Button
                variant="secondary"
                loading={cancel.isPending}
                data-testid="trial.cancel"
                onClick={() => cancel.mutate()}
              >
                {t('billing.trial.cancel')}
              </Button>
            ) : null}
          </div>
          {cancel.error ? (
            <Refusal problem={problemOf(cancel.error)} testId="trial.cancelProblem" />
          ) : null}
        </div>
      ) : null}

      {running === 'used' ? (
        <p className="text-fg-2" data-testid="trial.used">
          {t('web.billing.trial.used')}
        </p>
      ) : null}
      {running === 'badgeFirst' ? (
        <p className="text-fg-2" data-testid="trial.badgeFirst">
          {t('web.billing.offer.badgeFirst')}
        </p>
      ) : null}
      {running === 'unavailable' ? (
        <p className="text-fg-2" data-testid="trial.unavailable">
          {t('web.billing.trial.unavailable')}
        </p>
      ) : null}
    </section>
  );
};
