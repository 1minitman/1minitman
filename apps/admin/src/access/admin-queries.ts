import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { AdminsSearch } from '../lib/admins';
import { call } from '../lib/problem';

// The A08 reads (MOD-01-ADM-06a): a page of admins and one admin. An admin's sessions and
// activity are the A03 and A07 lists with `admin_id`; the writes come in MOD-01-ADM-06b.

export const ADMINS_PAGE_SIZE = 50;
export const ADMIN_SESSIONS_PAGE_SIZE = 50;

export const adminsListQuery = (search: AdminsSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['admins', 'list', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/admins', {
          params: {
            query: { limit: ADMINS_PAGE_SIZE, ...search, ...(cursor ? { cursor } : {}) },
          },
        }),
      ),
    retry: false,
  });

export const adminQuery = (adminId: string) =>
  queryOptions({
    queryKey: ['admins', 'one', adminId],
    queryFn: () =>
      call(api.GET('/admin/v1/admins/{admin_id}', { params: { path: { admin_id: adminId } } })),
    retry: false,
  });

export const adminSessionsQuery = (adminId: string, cursor?: string) =>
  queryOptions({
    queryKey: ['admin-sessions', { adminId, cursor: cursor ?? null }],
    queryFn: () =>
      call(
        api.GET('/admin/v1/admin-sessions', {
          params: {
            query: {
              limit: ADMIN_SESSIONS_PAGE_SIZE,
              admin_id: adminId,
              ...(cursor ? { cursor } : {}),
            },
          },
        }),
      ),
    retry: false,
  });
