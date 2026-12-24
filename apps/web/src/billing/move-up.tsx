import { Button, Notice, Spinner } from '@1minitman/ui-web';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { attemptKey } from '../lib/billing';
import { dayOf, isHttpsUrl, usd } from '../lib/billing-account';
import {
  changeRefusalKey,
  equationOf,
  mayMoveUp,
  type ProrationPreview,
} from '../lib/billing-change';
import { offerOf, type UpgradeView } from '../lib/billing-plans';
import { lookup, t } from '../lib/i18n';
import {
  ApiError,
  call,
  problemMessage,
  problemOf,
  retryUnlessRefused,
  type ApiProblem,
} from '../lib/problem';
import { plansQuery, tabStore } from './choose-plan';
import { billingQuery } from './plan-card';

// MOD-10-WEB-01b part 2 (P-0906; TRX-681): GD5 on the web for a live web Premium plan. The Gold
// offer: the steps still to do in the app (`GET /v1/upgrade?plan=gold`, a web read never completes
// an action, P-0919), then the proration preview, re-read whenever the tab regains focus since the
// credit shrinks as the period runs, and Pay, which opens the hosted checkout for what is due.
// Behind `payments.flutterwave_web` (home). The downgrade is P-0907.

const GOLD = 'gold' as const;

const Refusal = ({ problem, testId }: { problem: ApiProblem; testId: string }) => {
  const key = changeRefusalKey(problem.reason);
  return (
    <div data-testid={testId}>
      <Notice tone="error" title={key ? t(key) : problemMessage(problem)} />
    </div>
  );
};

export const MoveUp = () => {
  const billing = useQuery(billingQuery);
  const plans = useQuery(plansQuery);
  const allowed = mayMoveUp(billing.data);
  const upgrade = useQuery({
    queryKey: ['upgrade', GOLD],
    enabled: allowed,
    retry: retryUnlessRefused,
    queryFn: () =>
      call(api.GET('/v1/upgrade', { params: { query: { plan: GOLD } } })) as Promise<UpgradeView>,
  });
  const refusal = upgrade.error ? problemOf(upgrade.error) : null;
  const offer = offerOf(upgrade.data, refusal);
  const ready = allowed && offer?.kind === 'ready';
  const preview = useQuery({
    queryKey: ['proration-preview', GOLD],
    enabled: ready,
    retry: retryUnlessRefused,
    // The credit shrinks as the period runs (coordinator, 24 Dec 2026): read again on return.
    refetchOnWindowFocus: 'always',
    queryFn: () =>
      call(
        api.GET('/v1/billing/proration-preview', { params: { query: { plan: GOLD } } }),
      ) as Promise<ProrationPreview>,
  });
  const pay = useMutation({
    mutationFn: async () => {
      const changed = await call(
        api.POST('/v1/billing/flutterwave/subscription/change', {
          params: {
            header: { 'idempotency-key': attemptKey(tabStore(), () => crypto.randomUUID(), GOLD) },
          },
          body: { plan: GOLD },
        }),
      );
      // Only an https checkout leaves the app (P-0904); an upgrade always has one.
      if (changed.kind !== 'upgrade' || !isHttpsUrl(changed.checkout_url)) {
        throw new ApiError({ status: 200, reason: 'bad_response' });
      }
      return changed.checkout_url;
    },
    onSuccess: (url) => window.location.assign(url),
  });

  if (!allowed) return null;
  const row = plans.data?.plans.find((plan) => plan.code === GOLD);
  const gold = (row?.name_key ? lookup(row.name_key) : undefined) ?? t('plan.gold');
  const premium = t('plan.premium');
  const equation = equationOf(preview.data);
  const previewRefusal = preview.error ? problemOf(preview.error) : null;
  const payRefusal = pay.error ? problemOf(pay.error) : null;

  return (
    <section aria-labelledby="move-up-title" className="flex flex-col gap-3" data-testid="moveUp">
      <h2 id="move-up-title" className="text-h3 font-bold">
        {t('web.billing.change.title', { plan: gold })}
      </h2>
      {upgrade.isPending ? <Spinner /> : null}
      {refusal && offer === null ? <Notice tone="error" title={problemMessage(refusal)} /> : null}
      {offer?.kind === 'steps' ? (
        <div className="flex flex-col gap-1" data-testid="moveUp.steps">
          <p className="text-fg-2">{t('web.billing.offer.stepsFirst')}</p>
          <ol className="list-decimal pl-5 text-body-sm text-fg-2">
            {offer.left.map((step) => (
              <li key={step}>{lookup(`web.billing.step.${step}`) ?? step}</li>
            ))}
          </ol>
        </div>
      ) : null}
      {offer?.kind === 'badgeFirst' ? (
        <p className="text-fg-2" data-testid="moveUp.badgeFirst">
          {t('web.billing.offer.badgeFirst')}
        </p>
      ) : null}
      {ready && preview.isPending ? <Spinner /> : null}
      {previewRefusal ? <Refusal problem={previewRefusal} testId="moveUp.problem" /> : null}
      {ready && preview.data && !equation ? (
        <div data-testid="moveUp.problem">
          <Notice tone="error" title={t('web.billing.change.unavailable')} />
        </div>
      ) : null}
      {ready && equation && !previewRefusal ? (
        <div className="flex flex-col gap-2" data-testid="moveUp.preview">
          <p className="text-fg-2" data-testid="moveUp.current">
            {t('web.billing.change.current', { price: usd(equation.current), plan: premium })}
          </p>
          <p className="text-fg-2" data-testid="moveUp.credit">
            {t('web.billing.change.credit', { credit: usd(equation.credit), plan: premium })}
          </p>
          <p className="text-body font-bold" data-testid="moveUp.equation">
            {t('web.billing.change.equation', {
              price: usd(equation.price),
              credit: usd(equation.credit),
              due: usd(equation.due),
            })}
          </p>
          {equation.renewsAt ? (
            <p className="text-fg-2" data-testid="moveUp.renews">
              {t('web.billing.change.renews', { plan: gold, date: dayOf(equation.renewsAt) })}
            </p>
          ) : null}
          {payRefusal ? <Refusal problem={payRefusal} testId="moveUp.payProblem" /> : null}
          <p className="text-body-sm text-fg-2" data-testid="moveUp.amountNote">
            {t('web.billing.change.amountNote')}
          </p>
          <Button
            loading={pay.isPending || pay.isSuccess}
            data-testid="moveUp.pay"
            onClick={() => pay.mutate()}
          >
            {t('web.billing.change.pay', { due: usd(equation.due) })}
          </Button>
        </div>
      ) : null}
    </section>
  );
};
