import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import {
  invoiceQuery,
  subscriptionQuery,
  transactionQuery,
  type InvoiceSearch,
  type SubscriptionSearch,
  type TransactionSearch,
} from '../lib/billing';
import { call } from '../lib/problem';

// A19's ledger reads (MOD-10-ADM-01, P-0888), each under billing.read. A subscription's or a
// transaction's detail is read once per open (the API audits a detail view); lists are not polled.

export const subscriptionListQuery = (search: SubscriptionSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'subscriptions', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/billing/subscriptions', {
          params: { query: subscriptionQuery(search, cursor) as never },
        }),
      ),
    retry: false,
  });

export const subscriptionQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['revenue', 'subscription', id],
    queryFn: () =>
      call(api.GET('/admin/v1/billing/subscriptions/{id}', { params: { path: { id } } })),
    retry: false,
    staleTime: 60_000,
  });

export const transactionListQuery = (search: TransactionSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'transactions', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/billing/transactions', {
          params: { query: transactionQuery(search, cursor) as never },
        }),
      ),
    retry: false,
  });

export const transactionQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['revenue', 'transaction', id],
    queryFn: () =>
      call(api.GET('/admin/v1/billing/transactions/{id}', { params: { path: { id } } })),
    retry: false,
    staleTime: 60_000,
  });

export const invoiceListQuery = (search: InvoiceSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'invoices', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/billing/invoices', {
          params: { query: invoiceQuery(search, cursor) as never },
        }),
      ),
    retry: false,
  });

/** A signed, short-lived link to an invoice's PDF; asked for on the click, never cached. */
export const invoicePdfLink = (id: string) =>
  call(api.GET('/admin/v1/billing/invoices/{id}/pdf', { params: { path: { id } } }));

/** P-1311: A19's waiting payments, oldest first (`fulfilment_pending_at`). */
export const pendingFulfilmentQuery = (cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'pending-fulfilment', cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/billing/pending-fulfilment', {
          params: { query: (cursor ? { cursor } : {}) as never },
        }),
      ),
    retry: false,
  });
