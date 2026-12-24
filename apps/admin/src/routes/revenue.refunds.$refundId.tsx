import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { shortId } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { Money, StatusCell } from '../revenue/ledger-cells';
import { initiatedText, refundReasonLabel } from '../revenue/refund-cells';
import { refundQuery1 } from '../revenue/refund-queries';
import { RefundTabs } from '../revenue/refund-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A20 `/revenue/refunds/:id` (MOD-10-ADM-02, P-0890; TRX-665), for `billing.read`: the
// refund, its payment, who asked and its approval, the provider's id, attempts and any failure,
// what happens to the plan, and when it completed. A refund waiting for approval links to the
// request; one guided to the store says the member asks the store. A failed refund says the
// provider's message; retrying it waits on a route (GAP-MOD10-117).

export const Route = createFileRoute('/revenue/refunds/$refundId')({ component: RefundPage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function RefundPage() {
  const { refundId } = Route.useParams();
  const valid = UUID.test(refundId);
  const query = useQuery({ ...refundQuery1(refundId), enabled: valid });
  const title = t('admin.billing.refund');
  const header = <PageHeader title={title} crumbs={breadcrumbsFor('/revenue/refunds')} />;

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        {header}
        <div data-testid="refund.not_found">
          <Notice tone="error" title={t('admin.billing.refund_not_found')} />
        </div>
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        {header}
        <LoadFailed
          title={t('admin.billing.refunds_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const item = query.data;
  return (
    <>
      {header}
      <RefundTabs />
      {item.status === 'pending_approval' && item.approval_id ? (
        <div className="mb-4" data-testid="refund.awaiting">
          <Notice tone="info" title={t('admin.billing.refund_awaiting')}>
            <Link
              to="/access/approvals/$approvalId"
              params={{ approvalId: item.approval_id }}
              className="underline"
            >
              {t('admin.billing.refund_view_request')}
            </Link>
          </Notice>
        </div>
      ) : null}
      {item.status === 'failed' ? (
        <div className="mb-4" data-testid="refund.failed">
          <Notice tone="error" title={t('admin.billing.refund_failed')}>
            {item.failure_message ?? t('admin.billing.refund_failed_no_message')}
          </Notice>
        </div>
      ) : null}
      {item.store_guided ? (
        <div className="mb-4" data-testid="refund.store_guided">
          <Notice tone="info" title={t('admin.billing.refund_store_guided')} />
        </div>
      ) : null}
      <section aria-label={title} className="rounded-md border border-border p-4">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.billing.refund_ref')}</dt>
          <dd className="font-mono">{item.public_ref}</dd>
          <dt className="text-fg-2">{t('admin.billing.refund_payment')}</dt>
          <dd>
            <Link
              to="/revenue/transactions/$transactionId"
              params={{ transactionId: item.transaction_id }}
              className="font-mono underline"
              data-testid="refund.payment_link"
            >
              {shortId(item.transaction_id)}
            </Link>
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_amount')}</dt>
          <dd>
            <Money cents={item.amount_usd_cents} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.refund_reason')}</dt>
          <dd>{refundReasonLabel(item.reason)}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_status')}</dt>
          <dd data-testid="refund.status">
            <StatusCell status={item.status} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.refund_initiated_by')}</dt>
          <dd>{initiatedText(item)}</dd>
          <dt className="text-fg-2">{t('admin.billing.refund_access')}</dt>
          <dd>
            {item.access_action
              ? t(`admin.billing.refund_access_${item.access_action}` as MessageKey)
              : '—'}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.provider_reference')}</dt>
          <dd className="font-mono">{item.provider_refund_id ?? '—'}</dd>
          <dt className="text-fg-2">{t('admin.billing.refund_attempts')}</dt>
          <dd>{item.attempts}</dd>
          {item.attention ? (
            <>
              <dt className="text-fg-2">{t('admin.billing.refund_attention')}</dt>
              <dd className="font-mono" data-testid="refund.attention">
                {item.attention}
              </dd>
            </>
          ) : null}
          <dt className="text-fg-2">{t('admin.billing.column_created')}</dt>
          <dd>{formatDayTime(item.created_at)}</dd>
          <dt className="text-fg-2">{t('admin.billing.refund_completed')}</dt>
          <dd>{item.completed_at ? formatDayTime(item.completed_at) : '—'}</dd>
        </dl>
      </section>
    </>
  );
}
