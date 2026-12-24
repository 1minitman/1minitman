import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { chargedText } from '../lib/billing';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { refundability } from '../lib/refunds';
import { transactionQuery1 } from '../revenue/billing-queries';
import { InvoicePdfButton } from '../revenue/invoice-pdf';
import {
  Credit,
  EnvironmentBadge,
  MemberCell,
  Money,
  providerLabel,
  StatusCell,
} from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/transactions/:id` (MOD-10-ADM-01, P-0888; TRX-663): every field of a
// money row; its invoice (number and total, its PDF by signed link); its refunds. The amount is
// US dollars; the local charge is reference only. Refunding is A20's (P-0890).

export const Route = createFileRoute('/revenue/transactions/$transactionId')({
  component: TransactionPage,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function TransactionPage() {
  const { transactionId } = Route.useParams();
  const valid = UUID.test(transactionId);
  const query = useQuery({ ...transactionQuery1(transactionId), enabled: valid });
  const { holds } = useHolds();
  const crumbs = breadcrumbsFor('/revenue/transactions');
  const title = t('admin.billing.transaction');

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs} />
        <div data-testid="billing.not_found">
          <Notice tone="error" title={t('admin.billing.not_found')} />
        </div>
      </>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs} />
        <LoadFailed
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const { transaction: item, invoice, refunds } = query.data;
  const charged = chargedText(item.charged_amount_minor, item.charged_currency);
  // P-0890: A20's refund of this payment, for `billing.refund`, while some is left to refund and
  // the provider is not Apple's (rules 13 and 15).
  const canRefund = holds('billing.refund') && refundability(query.data).ok;

  return (
    <>
      <PageHeader
        title={title}
        crumbs={crumbs}
        actions={
          canRefund ? (
            <Link
              to="/revenue/refunds/new"
              search={{ transaction_id: item.id }}
              className="inline-flex min-h-11 items-center font-semibold underline"
              data-testid="billing.refund_link"
            >
              {t('admin.billing.refund_new')}
            </Link>
          ) : undefined
        }
      />
      <LedgerTabs />
      <section aria-label={title} className="rounded-md border border-border p-4">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.billing.column_time')}</dt>
          <dd>{formatDayTime(item.occurred_at)}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_member')}</dt>
          <dd>
            <MemberCell userId={item.user_id} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_product')}</dt>
          <dd className="font-mono">{item.product}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_kind')}</dt>
          <dd className="font-mono">{item.kind}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_status')}</dt>
          <dd>
            <StatusCell status={item.status} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_amount')}</dt>
          <dd>
            <Money cents={item.amount_usd_cents} testId="billing.amount" />
            {item.proration_credit_usd_cents > 0 ? (
              <span className="ml-2">
                <Credit cents={item.proration_credit_usd_cents} />
              </span>
            ) : null}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_charged')}</dt>
          <dd data-testid="billing.charged">
            {charged ? `${charged} · ${t('admin.billing.reference_only')}` : '—'}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_provider')}</dt>
          <dd>
            {providerLabel(item.provider)}
            <EnvironmentBadge environment={item.environment} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.provider_reference')}</dt>
          <dd className="font-mono">{item.provider_transaction_id}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_method')}</dt>
          <dd className="font-mono">{item.payment_method}</dd>
          <dt className="text-fg-2">{t('admin.billing.three_ds')}</dt>
          <dd>
            {item.three_ds_required === null
              ? '—'
              : t(item.three_ds_required ? 'admin.billing.yes' : 'admin.billing.no')}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_failure')}</dt>
          <dd className="font-mono">{item.failure_code ?? '—'}</dd>
          {item.subscription_id ? (
            <>
              <dt className="text-fg-2">{t('admin.billing.subscription')}</dt>
              <dd>
                <Link
                  to="/revenue/subscriptions/$subscriptionId"
                  params={{ subscriptionId: item.subscription_id }}
                  className="underline"
                  data-testid="billing.subscription_link"
                >
                  {t('admin.billing.open')}
                </Link>
              </dd>
            </>
          ) : null}
          {item.fulfilment_pending_at ? (
            <>
              <dt className="text-fg-2">{t('admin.billing.fulfilment_pending')}</dt>
              <dd>{formatDayTime(item.fulfilment_pending_at)}</dd>
            </>
          ) : null}
        </dl>
      </section>

      <section className="mt-6" aria-labelledby="billing-invoice">
        <h2 id="billing-invoice" className="mb-2 text-heading-sm">
          {t('admin.billing.invoice')}
        </h2>
        {invoice ? (
          <p
            className="flex flex-wrap items-center gap-3 text-body-sm"
            data-testid="billing.invoice"
          >
            <span className="font-mono">{invoice.number}</span>
            <Money cents={invoice.total_usd_cents} />
            <InvoicePdfButton id={invoice.id} rendered={invoice.rendered} />
          </p>
        ) : (
          <p className="text-body-sm text-fg-2">{t('admin.billing.no_invoice')}</p>
        )}
      </section>

      <section className="mt-6" aria-labelledby="billing-refunds">
        <h2 id="billing-refunds" className="mb-2 text-heading-sm">
          {t('admin.billing.refunds')}
        </h2>
        {refunds.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.billing.no_refunds')}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-body-sm" data-testid="billing.refunds">
            {refunds.map((refund) => (
              <li key={refund.id} className="flex flex-wrap items-center gap-2">
                <span className="text-fg-2">{formatDayTime(refund.created_at)}</span>
                <Money cents={refund.amount_usd_cents} />
                <span className="font-mono">{refund.reason}</span>
                <StatusCell status={refund.status} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
