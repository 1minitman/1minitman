import { Button, Notice, Spinner } from '@1minitman/ui-web';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api } from '../lib/api';
import { attemptKey } from '../lib/billing';
import { isHttpsUrl, usd } from '../lib/billing-account';
import {
  mayAskUpgrade,
  offerOf,
  PAID_PLANS,
  webPriceOf,
  type PaidPlan,
  type PlanRow,
  type UpgradeView,
} from '../lib/billing-plans';
import { lookup, t } from '../lib/i18n';
import { ApiError, call, problemMessage, problemOf, retryUnlessRefused } from '../lib/problem';
import { trialLive } from '../lib/billing-trial';
import { useOnRestoredFromCache } from '../lib/use-restored-from-cache';
import { billingQuery } from './plan-card';
import { trialQuery } from './trial-query';

// MOD-10-WEB-01b part 1 (P-0905; TRX-680): P5 and GD5 on the web. For a member with no live plan:
// each paid plan with its web price, and what stands between the member and it (the Black Badge,
// the steps finished in the app) or a Start button that opens Flutterwave's hosted checkout.
// Behind `payments.flutterwave_web` (home). Moving a live Premium plan up to Gold is P-0906
// (move-up.tsx); other changes are P-0907.

/** `GET /v1/plans`, shared with the Gold move-up (P-0906): one request, one cache entry. */
export const plansQuery = {
  queryKey: ['plans'],
  retry: retryUnlessRefused,
  queryFn: () => call(api.GET('/v1/plans', {})) as Promise<{ plans: PlanRow[] }>,
};

export const tabStore = () => (typeof sessionStorage === 'undefined' ? undefined : sessionStorage);

/** A catalogue key the API names; a key the bundle lacks is skipped (coordinator, 23 Dec 2026). */
const copy = (key: string | null | undefined) => (key ? lookup(key) : undefined);

const Offer = ({ plan, row }: { plan: PaidPlan; row: PlanRow | undefined }) => {
  const billing = useQuery(billingQuery);
  const allowed = mayAskUpgrade(billing.data, plan);
  const upgrade = useQuery({
    queryKey: ['upgrade', plan],
    enabled: allowed,
    retry: retryUnlessRefused,
    queryFn: () =>
      call(api.GET('/v1/upgrade', { params: { query: { plan } } })) as Promise<UpgradeView>,
  });
  // P-1240 (TRX-1014): a second press before the button shows it is busy (a double click, Enter
  // twice) starts nothing. `isPending` is read on the next render, too late for the second press.
  const starting = useRef(false);
  const start = useMutation({
    mutationFn: async () => {
      const started = await call(
        api.POST('/v1/billing/flutterwave/subscription', {
          params: {
            header: { 'idempotency-key': attemptKey(tabStore(), () => crypto.randomUUID(), plan) },
          },
          body: { plan },
        }),
      );
      // Only an https link leaves the app (P-0904).
      if (!isHttpsUrl(started.checkout_url)) {
        throw new ApiError({ status: 200, reason: 'bad_response' });
      }
      return started.checkout_url;
    },
    onSuccess: (url) => window.location.assign(url),
    // A refusal ends the attempt: Start may be pressed again.
    onError: () => {
      starting.current = false;
    },
  });
  const begin = () => {
    if (starting.current) return;
    starting.current = true;
    start.mutate();
  };
  // P-1246 (TRX-1020): Back from the checkout can restore this page from the back-forward cache
  // with Start still busy and the latch set; Start is made ready again. The attempt key stays, so
  // a new press gets the same attempt.
  useOnRestoredFromCache(() => {
    starting.current = false;
    start.reset();
  });

  if (!allowed) return null;
  const refusal = upgrade.error ? problemOf(upgrade.error) : null;
  const offer = offerOf(upgrade.data, refusal);
  const price = webPriceOf(row);
  const name = copy(row?.name_key) ?? t(`plan.${plan}`);
  const tagline = copy(row?.tagline_key);
  const perks = (row?.key_perk_keys ?? []).flatMap((key) => {
    const text = copy(key);
    return text ? [text] : [];
  });
  const failed = start.error ? problemOf(start.error) : null;

  return (
    <li className="flex flex-col gap-2 border-b border-border py-3" data-testid={`offer.${plan}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-body font-bold">{name}</h3>
        <span className="font-bold" data-testid={`offer.${plan}.price`}>
          {price === null
            ? t('web.billing.offer.priceNotSet')
            : t('web.billing.offer.perMonth', { price: usd(price) })}
        </span>
      </div>
      {tagline ? <p className="text-body-sm text-fg-2">{tagline}</p> : null}
      {perks.length > 0 ? (
        <ul className="text-body-sm text-fg-2" data-testid={`offer.${plan}.perks`}>
          {perks.map((perk) => (
            <li key={perk}>{perk}</li>
          ))}
        </ul>
      ) : null}
      {upgrade.isPending ? <Spinner /> : null}
      {refusal && offer === null ? <Notice tone="error" title={problemMessage(refusal)} /> : null}
      {offer?.kind === 'badgeFirst' ? (
        <p className="text-fg-2" data-testid={`offer.${plan}.badgeFirst`}>
          {t('web.billing.offer.badgeFirst')}
        </p>
      ) : null}
      {offer?.kind === 'steps' ? (
        <div className="flex flex-col gap-1" data-testid={`offer.${plan}.steps`}>
          <p className="text-fg-2">{t('web.billing.offer.stepsFirst')}</p>
          <ol className="list-decimal pl-5 text-body-sm text-fg-2">
            {offer.left.map((step) => (
              <li key={step}>{lookup(`web.billing.step.${step}`) ?? step}</li>
            ))}
          </ol>
        </div>
      ) : null}
      {offer?.kind === 'ready' && price !== null ? (
        <>
          {failed ? (
            <div data-testid={`offer.${plan}.problem`}>
              {/* P-1080 (TRX-856): the answer to Start; `live` for the info tone (an error is
                  always announced). */}
              <Notice
                tone={failed.reason === 'subscription_exists' ? 'info' : 'error'}
                live
                title={
                  failed.reason === 'subscription_exists'
                    ? t('web.billing.offer.exists')
                    : failed.reason === 'verification_required'
                      ? t('web.billing.offer.badgeFirst')
                      : failed.reason === 'dependency_unavailable'
                        ? t('web.billing.offer.unavailable')
                        : problemMessage(failed)
                }
              />
            </div>
          ) : null}
          <Button
            loading={start.isPending || start.isSuccess}
            data-testid={`offer.${plan}.start`}
            onClick={begin}
          >
            {t('web.billing.offer.start', { plan: name })}
          </Button>
        </>
      ) : null}
    </li>
  );
};

export const ChoosePlan = () => {
  const billing = useQuery(billingQuery);
  const plans = useQuery(plansQuery);
  // P-0920: while a free trial runs, Premium is kept from the trial card, not offered here.
  const trial = useQuery({ ...trialQuery, enabled: billing.data?.subscription === null });
  const [now] = useState(() => Date.now());
  // Only for a member with no live plan; one with a plan sees BL1 (P-0904).
  if (!billing.data || billing.data.subscription !== null) return null;
  const rows = plans.data?.plans ?? [];
  const onTrial = trialLive(trial.data?.trial, now);
  const offered = PAID_PLANS.filter(
    (plan) => mayAskUpgrade(billing.data, plan) && !(onTrial && plan === 'premium'),
  );
  if (offered.length === 0) return null;

  return (
    <section aria-labelledby="choose-title" className="flex flex-col gap-3" data-testid="choose">
      <h2 id="choose-title" className="text-h3 font-bold">
        {t('web.billing.offer.title')}
      </h2>
      {plans.isError ? (
        <Notice tone="error" title={problemMessage(problemOf(plans.error))} />
      ) : null}
      <ul className="flex flex-col">
        {offered.map((plan) => (
          <Offer key={plan} plan={plan} row={rows.find((row) => row.code === plan)} />
        ))}
      </ul>
    </section>
  );
};
