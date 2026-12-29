import { DataTable, EmptyState, Select, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { invoiceSearch, isFiltered, type AdminInvoice, type InvoiceSearch } from '../lib/billing';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { invoiceListQuery } from '../revenue/billing-queries';
import { InvoicePdfButton } from '../revenue/invoice-pdf';
import { MemberCell, Money, providerLabel } from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/invoices` (MOD-10-ADM-01, P-0888; TRX-663): invoices, newest first,
// each with its number, member, total in US dollars, how it was billed, its payment and its PDF
// (a signed link asked for on the click; "not generated yet" until rendered). Needs billing.read.

export const Route = createFileRoute('/revenue/invoices')({
  validateSearch: invoiceSearch,
  component: Invoices,
});

const PAGE_SIZE = 50;

function Invoices() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...invoiceListQuery(search, cursor),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = (key: keyof InvoiceSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    setCursors([]);
    void navigate({ search: invoiceSearch(next), replace: true });
  };

  const columns: DataTableColumn<AdminInvoice>[] = [
    {
      id: 'number',
      header: t('admin.billing.column_number'),
      priority: true,
      cell: (item) => (
        <span className="font-mono" data-testid="billing.invoice_number">
          {item.number}
        </span>
      ),
    },
    {
      id: 'issued',
      header: t('admin.billing.column_issued'),
      cell: (item) => formatDayTime(item.issued_at),
    },
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      cell: (item) => <MemberCell userId={item.user_id} />,
    },
    {
      id: 'total',
      header: t('admin.billing.column_total'),
      cell: (item) => <Money cents={item.total_usd_cents} testId="billing.amount" />,
    },
    {
      id: 'billed_via',
      header: t('admin.billing.column_billed_via'),
      cell: (item) => providerLabel(item.billed_via),
    },
    {
      id: 'payment',
      header: t('admin.billing.column_payment'),
      cell: (item) => (
        <Link
          to="/revenue/transactions/$transactionId"
          params={{ transactionId: item.transaction_id }}
          className="underline"
        >
          {t('admin.billing.open')}
        </Link>
      ),
    },
    {
      id: 'pdf',
      header: t('admin.billing.pdf'),
      cell: (item) => <InvoicePdfButton id={item.id} rendered={item.rendered} />,
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.billing.invoices')}
        description={t('admin.billing.invoices_description')}
        crumbs={breadcrumbsFor('/revenue/invoices')}
      />
      <LedgerTabs />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.sort')}
          <Select
            value={search.oldest ? 'oldest' : ''}
            frameClassName="w-40"
            data-testid="billing.sort"
            onChange={(event) => setFilter('oldest', event.target.value === 'oldest' ? 'true' : '')}
          >
            <option value="">{t('admin.billing.sort_newest')}</option>
            <option value="oldest">{t('admin.billing.sort_oldest')}</option>
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="billing.empty">
          <EmptyState
            title={t(
              isFiltered(search) ? 'admin.billing.empty_filtered' : 'admin.billing.empty_invoices',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.invoices')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.number}
          labels={dataTableLabels<AdminInvoice>(PAGE_SIZE)}
          data-testid="billing.invoices_table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () =>
                    page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                },
              }
            : {})}
        />
      )}
    </>
  );
}
