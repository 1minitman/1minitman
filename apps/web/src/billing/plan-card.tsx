import { Notice, Spinner } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import {
  bannerLineOf,
  cardLineOf,
  isHttpsUrl,
  isStoreBilled,
  type BillingSummary,
} from '../lib/billing-account';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf, retryUnlessRefused } from '../lib/problem';

// MOD-10-WEB-02a (P-0904; TRX-679): BL1 on the web, read only. The plan, the API's banner,
// where it is billed, the saved web card, and for a store-billed plan the store's own page.
// Changing or cancelling the plan is WEB-02b (P-0907).

const planName = (plan: 'free' | 'premium' | 'gold') => t(`plan.${plan}`);

/** BL1's read, shared with the plan offers (P-0905): one request, one cache entry. */
export const billingQuery = {
  queryKey: ['billing'],
  retry: retryUnlessRefused,
  queryFn: () => call(api.GET('/v1/me/billing')) as Promise<BillingSummary>,
};

export const PlanCard = () => {
  const billing = useQuery(billingQuery);
  const data = billing.data;
  const banner = data ? bannerLineOf(data, planName) : null;
  const card = data ? cardLineOf(data.payment_method) : null;
  const via = data?.subscription?.billed_via;

  return (
    <section aria-labelledby="plan-title" className="flex flex-col gap-3" data-testid="plan">
      <h2 id="plan-title" className="text-h3 font-bold">
        {t('web.billing.plan.title')}
      </h2>
      {billing.isPending ? <Spinner /> : null}
      {billing.isError && !data ? (
        <Notice tone="error" title={problemMessage(problemOf(billing.error))} />
      ) : null}
      {data ? (
        <>
          <p className="text-body" data-testid="plan.name">
            {t('web.billing.plan.current', { plan: planName(data.plan) })}
          </p>
          {banner ? (
            <div data-testid={`plan.banner.${data.banner}`}>
              <Notice tone={banner.tone} title={t(banner.key, banner.values)} />
            </div>
          ) : null}
          {via ? (
            <p className="text-fg-2" data-testid="plan.via">
              {t(`web.billing.via.${via}`)}
            </p>
          ) : null}
          {card ? (
            <p className="text-fg-2" data-testid="plan.card">
              {card.expiry
                ? t('web.billing.card', { ...card, expiry: card.expiry })
                : t('web.billing.cardNoExpiry', { brand: card.brand, last4: card.last4 })}
            </p>
          ) : null}
          {isStoreBilled(data) ? (
            <p className="text-fg-2" data-testid="plan.store">
              {t('web.billing.store.note')}{' '}
              {isHttpsUrl(data.store_manage_url) ? (
                <a
                  className="underline"
                  href={data.store_manage_url}
                  rel="noopener noreferrer"
                  target="_blank"
                  data-testid="plan.storeLink"
                >
                  {t('web.billing.store.manage')}
                </a>
              ) : null}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
};
