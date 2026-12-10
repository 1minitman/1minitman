import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { ApprovalStatus, ApprovalTab } from '../lib/approvals';
import { call } from '../lib/problem';

// The A06 reads (MOD-01-ADM-04a): the requests in a tab, newest first, and one request with its
// target as it is now and its audit rows. Everything under ['approvals'] is read again when the
// stream says a request was made or decided.

export const APPROVALS_PAGE_SIZE = 50;

export interface ApprovalsFilter {
  tab: ApprovalTab;
  status?: ApprovalStatus;
  permission_key?: string;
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
