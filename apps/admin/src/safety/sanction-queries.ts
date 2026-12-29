import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import type { AdminSanctionsLadder, SanctionReason } from '../lib/sanctions';

// A16's sanctions ladder and reason codes reads (MOD-09-ADM-03 part b, P-0794). Both need
// sanctions.manage. The ladder's version is its ETag, so the body is enough for `If-Match`.

export const ladderQuery = () =>
  queryOptions({
    queryKey: ['safety', 'sanctions', 'ladder'],
    queryFn: async () =>
      (await call(api.GET('/admin/v1/sanctions/ladder', {}))) as AdminSanctionsLadder,
    retry: false,
  });

export const reasonsQuery = () =>
  queryOptions({
    queryKey: ['safety', 'sanctions', 'reasons'],
    queryFn: async () =>
      ((await call(api.GET('/admin/v1/sanctions/reasons', {}))) as { items: SanctionReason[] })
        .items,
    retry: false,
  });
