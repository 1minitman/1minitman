import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { auditQuery } from '../lib/audit';
import { call } from '../lib/problem';

// The A07 reads (MOD-01-ADM-05a): one page of the audit log, one row with its changes and
// hashes, and the latest tamper check. The log is append-only, so nothing here is written.

export const AUDIT_PAGE_SIZE = 50;

export type AuditListParams = ReturnType<typeof auditQuery> & { cursor?: string };

export const auditListQuery = (params: AuditListParams) =>
  queryOptions({
    queryKey: ['audit', 'list', params],
    queryFn: () =>
      call(
        api.GET('/admin/v1/audit', { params: { query: { limit: AUDIT_PAGE_SIZE, ...params } } }),
      ),
    retry: false,
  });

export const auditEntryQuery = (createdAt: string, id: string) =>
  queryOptions({
    queryKey: ['audit', 'one', createdAt, id],
    queryFn: () =>
      call(
        api.GET('/admin/v1/audit/{created_at}/{id}', {
          params: { path: { created_at: createdAt, id } },
        }),
      ),
    retry: false,
  });

export const chainStatusQuery = queryOptions({
  queryKey: ['audit', 'chain'],
  queryFn: () => call(api.GET('/admin/v1/audit/chain-status')),
  retry: false,
});
