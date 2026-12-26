import { Button, Notice, Spinner } from '@1minitman/ui-web';
import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { api } from '../lib/api';
import { charged, dayOf, isHttpsUrl, usd } from '../lib/billing-account';
import { lookup, t } from '../lib/i18n';
import { ApiError, call, problemMessage, problemOf, retryUnlessRefused } from '../lib/problem';

// MOD-10-WEB-02a (P-0904; TRX-679): BL2 on the web. The member's payments, newest first, in
// keyset pages; each row's receipt once it is issued. Amounts are USD with two decimals, plus
// what the card was charged when that was another currency (coordinator, 23 Dec 2026).

interface HistoryItem {
  id: string;
  occurred_at: string;
  kind: string;
  status: string;
  product: string;
  amount_usd_cents: number;
  charged_amount_minor: number | null;
  charged_currency: string | null;
  invoice_id: string | null;
  invoice_number: string | null;
}
interface HistoryPage {
  items: HistoryItem[];
  next_cursor: string | null;
  has_more: boolean;
}

const Receipt = ({ item }: { item: HistoryItem & { invoice_id: string } }) => {
  const open = useMutation({
    mutationFn: async () => {
      const link = await call(
        api.GET('/v1/me/invoices/{id}/pdf', { params: { path: { id: item.invoice_id } } }),
      );
      if (!isHttpsUrl(link.url)) throw new ApiError({ status: 200, reason: 'bad_response' });
      return link.url;
    },
    onSuccess: (url) => window.location.assign(url),
  });
  const reason = open.error ? problemOf(open.error).reason : null;
  return (
    <div className="flex flex-col gap-2">
      <Button
        variant="secondary"
        loading={open.isPending}
        data-testid={`payments.receipt.${item.id}`}
        onClick={() => open.mutate()}
      >
        {t('web.billing.history.receipt', { number: item.invoice_number ?? '' })}
      </Button>
      {reason ? (
        <div data-testid={`payments.receiptProblem.${item.id}`}>
          {/* P-1080 (TRX-856): the answer to the receipt button; `live` for the info tone. */}
          <Notice
            tone={reason === 'not_rendered' ? 'info' : 'error'}
            live
            title={
              reason === 'not_rendered'
                ? t('web.billing.history.receiptPreparing')
                : reason === 'not_found'
                  ? t('web.billing.history.receiptNotFound')
                  : problemMessage(problemOf(open.error))
            }
          />
        </div>
      ) : null}
    </div>
  );
};

const Row = ({ item }: { item: HistoryItem }) => {
  const local = charged(item.charged_amount_minor, item.charged_currency);
  return (
    <li
      className="flex flex-col gap-1 border-b border-border py-3"
      data-testid={`payments.row.${item.id}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-bold">{lookup(`product.${item.product}`) ?? item.product}</span>
        <span className="font-bold" data-testid={`payments.amount.${item.id}`}>
          {usd(item.amount_usd_cents)}
        </span>
      </div>
      <p className="text-body-sm text-fg-2">
        {dayOf(item.occurred_at)} · {lookup(`web.billing.kind.${item.kind}`) ?? item.kind} ·{' '}
        {lookup(`web.billing.status.${item.status}`) ?? item.status}
      </p>
      {local ? (
        <p className="text-body-sm text-fg-2" data-testid={`payments.charged.${item.id}`}>
          {t('web.billing.history.charged', { amount: local })}
        </p>
      ) : null}
      {item.invoice_id ? <Receipt item={{ ...item, invoice_id: item.invoice_id }} /> : null}
    </li>
  );
};

export const Payments = () => {
  const pages = useInfiniteQuery({
    queryKey: ['billing', 'history'],
    retry: retryUnlessRefused,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      call(
        api.GET('/v1/me/billing/history', {
          params: { query: pageParam ? { cursor: pageParam } : {} },
        }),
      ) as Promise<HistoryPage>,
    getNextPageParam: (last) => (last.has_more && last.next_cursor ? last.next_cursor : undefined),
  });
  const items = pages.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <section
      aria-labelledby="payments-title"
      className="flex flex-col gap-3"
      data-testid="payments"
    >
      <h2 id="payments-title" className="text-h3 font-bold">
        {t('web.billing.history.title')}
      </h2>
      {pages.isPending ? <Spinner /> : null}
      {pages.isError && items.length === 0 ? (
        <Notice tone="error" title={problemMessage(problemOf(pages.error))} />
      ) : null}
      {pages.isSuccess && items.length === 0 ? (
        <p className="text-fg-2" data-testid="payments.empty">
          {t('web.billing.history.empty')}
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul className="flex flex-col">
          {items.map((item) => (
            <Row key={item.id} item={item} />
          ))}
        </ul>
      ) : null}
      {pages.hasNextPage ? (
        <Button
          variant="secondary"
          loading={pages.isFetchingNextPage}
          data-testid="payments.more"
          onClick={() => void pages.fetchNextPage()}
        >
          {t('web.billing.history.more')}
        </Button>
      ) : null}
    </section>
  );
};
