import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { ApprovalSort, ApprovalStatus, ApprovalTab } from '../lib/approvals';
import { call } from '../lib/problem';

// The A06 reads (MOD-01-ADM-04a): the requests in a tab, in the chosen order and filters, and
// one request with its target as it is now, its audit rows and whether the reader may decide it.
// Everything under ['approvals'] is read again when the stream says a request was made or
// decided.

export const APPROVALS_PAGE_SIZE = 50;

export interface ApprovalsFilter {
  tab: ApprovalTab;
  sort: ApprovalSort;
  status?: ApprovalStatus;
  permission_key?: string;
  requester_id?: string;
  target_type?: string;
  /** Instants (ISO 8601): `from` inclusive, `to` exclusive, on the request time. */
  from?: string;
  to?: string;
  cursor?: string;
}

export const approvalsQuery = (filter: ApprovalsFilter) =>
  queryOptions({
    queryKey: ['approvals', 'list', filter],
    queryFn: () =>
      call(
        api.GET('/admin/v1/approvals', {
          params: { query: { limit: APPROVALS_PAGE_SIZE, ...filter } },
        }),
      ),
    retry: false,
  });

export const approvalQuery = (approvalId: string) =>
  queryOptions({
    queryKey: ['approvals', 'one', approvalId],
    queryFn: () =>
      call(
        api.GET('/admin/v1/approvals/{approval_id}', {
          params: { path: { approval_id: approvalId } },
        }),
      ),
    retry: false,
  });
