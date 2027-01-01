import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { AdminDeletion } from '../lib/privacy-deletions';
import { call } from '../lib/problem';

// A36's Deletions read (P-1418, TRX-1193): `GET /admin/v1/privacy/deletions`, `privacy.requests`.

export const DELETIONS_PAGE_SIZE = 25;

export interface DeletionsPage {
  items: AdminDeletion[];
  next_cursor: string | null;
  prev_cursor: string | null;
  has_more: boolean;
}

export const deletionsQuery = (query: Record<string, string>) =>
  queryOptions({
    queryKey: ['privacy', 'deletions', 'list', query],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/deletions', {
          params: { query: { limit: DELETIONS_PAGE_SIZE, ...query } },
        } as never),
      )) as DeletionsPage,
    retry: false,
    placeholderData: keepPreviousData,
  });
