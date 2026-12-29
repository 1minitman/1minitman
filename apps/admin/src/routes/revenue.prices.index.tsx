import {
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  StatusBadge,
  useToast,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, SentNotices, ViewRequest, useSent } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { isStepUpCancelled } from '../auth/step-up';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { isOpen, pricesSearch, productName, type AdminPrice } from '../lib/plans';
import { ApiError, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { useValidSearch } from '../lib/route-search';
import { Money, providerLabel } from '../revenue/ledger-cells';
import { StoreProductId, intervalLabel } from '../revenue/plan-cells';
import { pricesQuery, useClosePrice } from '../revenue/plan-queries';
import { PlanTabs } from '../revenue/plan-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A21 `/revenue/prices` (MOD-10-ADM-03, P-1209): the current price versions, or every
// version with "Show history" (`history=true`), under billing.read. A store product id that is
// still a `TBD:` placeholder shows "Not set" (OD-12). A `plans.manage` holder may ask for a new
// version or to close an open one; both wait for a second holder's approval, so the page says it
// was sent, not done, and while one waits the row says so instead of offering another (P-1253).

export const Route = createFileRoute('/revenue/prices/')({
  validateSearch: pricesSearch,
  component: Prices,
});

function Prices() {
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const history = search.history === true;
  const query = useQuery(pricesQuery(history));
  const { holds } = useHolds();
  const canManage = holds('plans.manage');
  const { sent, add } = useSent();
  const [closing, setClosing] = useState<AdminPrice>();
  const close = useClosePrice();
  const toast = useToast();
  const rows = query.data?.items ?? [];

  const columns: DataTableColumn<AdminPrice>[] = [
    {
      id: 'product',
      header: t('admin.plans.column_product'),
      priority: true,
      cell: (row) => <span data-testid="plans.product">{productName(row.product)}</span>,
    },
    {
      id: 'provider',
      header: t('admin.plans.column_provider'),
      cell: (row) => providerLabel(row.provider),
    },
    {
      id: 'version',
      header: t('admin.plans.column_version'),
      cell: (row) => <span className="tabular-nums">{row.version}</span>,
    },
    {
      id: 'amount',
      header: t('admin.plans.column_amount'),
      priority: true,
      cell: (row) => <Money cents={row.amount_usd_cents} testId="plans.amount" />,
    },
    {
      id: 'interval',
      header: t('admin.plans.column_interval'),
      cell: (row) => intervalLabel(row.interval),
    },
    {
      id: 'trial',
      header: t('admin.plans.column_trial_days'),
      cell: (row) => <span className="tabular-nums">{row.trial_days}</span>,
    },
    {
      id: 'from',
      header: t('admin.plans.column_valid_from'),
      cell: (row) => formatDayTime(row.valid_from),
    },
    {
      id: 'to',
      header: t('admin.plans.column_valid_to'),
      cell: (row) => (row.valid_to ? formatDayTime(row.valid_to) : t('admin.plans.open')),
    },
    {
      id: 'active',
      header: t('admin.plans.column_active'),
      cell: (row) => (
        <StatusBadge form={row.is_active ? 'solid' : 'soft'}>
          {t(row.is_active ? 'admin.plans.active' : 'admin.plans.inactive')}
        </StatusBadge>
      ),
    },
    {
      id: 'store',
      header: t('admin.plans.column_store_id'),
      cell: (row) => <StoreProductId id={row.provider_product_id} />,
    },
    ...(canManage
      ? [
          {
            id: 'actions',
            header: t('admin.plans.column_actions'),
            cell: (row: AdminPrice) =>
              // P-1253 (TRX-1027; GAP-MOD10-123): a change already waiting is said, linked, and no
              // second one is offered until a second admin decides it.
              row.pending_approval_id ? (
                <span className="flex items-center gap-2" data-testid="plans.waiting">
                  <span className="text-body-sm text-fg-2">{t('admin.plans.waiting')}</span>
                  <ViewRequest id={row.pending_approval_id} />
                </span>
              ) : isOpen(row) ? (
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => setClosing(row)}
                  aria-label={t('admin.plans.close_label', {
                    product: productName(row.product),
                    provider: providerLabel(row.provider),
                    version: row.version,
                  })}
                  data-testid="plans.close"
                >
                  {t('admin.plans.close')}
                </Button>
              ) : null,
          },
        ]
      : []),
  ];

  const values = closing
    ? {
        product: productName(closing.product),
        provider: providerLabel(closing.provider),
        version: closing.version,
      }
    : { product: '', provider: '', version: 0 };

  return (
    <>
      <PageHeader
        title={t('admin.plans.prices_title')}
        description={t('admin.plans.prices_description')}
        crumbs={breadcrumbsFor('/revenue/prices')}
        actions={
          canManage ? (
            <Button asChild>
              <Link to="/revenue/prices/new" data-testid="plans.new">
                {t('admin.plans.new_version')}
              </Link>
            </Button>
          ) : undefined
        }
      />
      <PlanTabs />
      <SentNotices sent={sent} />
      <label className="mb-4 inline-flex min-h-11 items-center gap-2 text-body-sm">
        <Checkbox
          checked={history}
          onChange={(event) =>
            void navigate({
              search: event.target.checked ? { history: true } : {},
              replace: true,
            })
          }
          data-testid="plans.history"
        />
        {t('admin.plans.show_history')}
      </label>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.plans.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState title={t('admin.plans.empty_prices')} />
      ) : (
        <DataTable
          caption={t(history ? 'admin.plans.prices_caption_history' : 'admin.plans.prices_caption')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => `${productName(row.product)} · ${providerLabel(row.provider)}`}
          labels={dataTableLabels<AdminPrice>(rows.length)}
          data-testid="plans.prices"
        />
      )}
      <ConfirmDialog
        open={closing !== undefined}
        onOpenChange={(next) => {
          if (!next && !close.busy) setClosing(undefined);
        }}
        title={t('admin.plans.close_title', values)}
        description={t('admin.plans.close_body')}
        note={t('admin.plans.approval_note')}
        destructive
        reason={{
          label: t('admin.sessions.reason'),
          requirement: t('admin.sessions.reason_requirement'),
          minLength: LIMITS.reason.min,
          maxLength: LIMITS.reason.max,
          tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
          tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
        }}
        labels={{ confirm: t('admin.plans.close_confirm'), cancel: t('admin.common.cancel') }}
        busy={close.busy}
        onConfirm={(reason) => {
          if (!closing) return;
          close
            .run(closing.id, reason)
            .then((request) => {
              add([request]);
              setClosing(undefined);
            })
            .catch((error: unknown) => {
              if (isStepUpCancelled(error)) return;
              // P-1014: no answer came back; the dialog stays open and a second press sends the
              // same request with the same key.
              if (error instanceof ApiError && error.problem.status === 0) {
                toast.show({ tone: 'error', message: t('admin.billing.no_answer') });
                return;
              }
              setClosing(undefined);
              toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
            });
        }}
      />
    </>
  );
}
