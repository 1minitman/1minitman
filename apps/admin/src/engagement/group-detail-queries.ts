import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { membersQuery, TRANSFER_QUERY, type MemberRoleFilter } from '../lib/group-detail';
import { call } from '../lib/problem';
import { collectPages } from '../lib/rbac';

// A18's group detail (MOD-12-ADM-02, P-0896): the group, a page of its members, and every active
// admin for the transfer picker. Keyed under ['engagement', 'groups'], so a write's refresh
// (`useGroupActions`) reads them again too.

export const groupDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ['engagement', 'groups', 'detail', id],
    queryFn: () => call(api.GET('/admin/v1/groups/{id}', { params: { path: { id } } })),
    retry: false,
  });

export const groupMembersQuery = (id: string, role: MemberRoleFilter, cursor?: string) =>
  queryOptions({
    queryKey: ['engagement', 'groups', 'members', id, role, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/groups/{id}/members', {
          params: { path: { id }, query: membersQuery(role, cursor) as never },
        }),
      ),
    retry: false,
  });

/** Every active admin of the group (a group holds at most 500 members). */
export const groupAdminsQuery = (id: string) =>
  queryOptions({
    queryKey: ['engagement', 'groups', 'admins', id],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/groups/{id}/members', {
            params: {
              path: { id },
              query: { ...TRANSFER_QUERY, ...(cursor ? { cursor } : {}) } as never,
            },
          }),
        ),
      ),
    retry: false,
  });
