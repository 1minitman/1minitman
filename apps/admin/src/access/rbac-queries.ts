import { infiniteQueryOptions, queryOptions, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import { meQuery } from '../lib/session';

// The A05 reads (MOD-01-ADM-03). Roles, the catalogue and the matrix are small and come whole;
// grants are paged. Admin names (every page of them) come from `GET /admins` (`admins.read`), place names from the
// cities list (`config.markets`), and requests waiting on a role from `GET /approvals`; each
// is fetched only when the signed-in admin holds what it needs (GAP-MOD01-40).

export const permissionsQuery = queryOptions({
  queryKey: ['rbac', 'permissions'],
  queryFn: () => call(api.GET('/admin/v1/permissions')),
  retry: false,
  staleTime: 60_000,
});

export const rolesQuery = queryOptions({
  queryKey: ['rbac', 'roles'],
  queryFn: () => call(api.GET('/admin/v1/roles')),
  retry: false,
});

export const roleQuery = (roleId: string) =>
  queryOptions({
    queryKey: ['rbac', 'roles', roleId],
    queryFn: () =>
      call(api.GET('/admin/v1/roles/{role_id}', { params: { path: { role_id: roleId } } })),
    retry: false,
  });

/** `GET /roles/{role_id}/history` (TRX-183): newest first, a page at a time ("Show more"). */
export const ROLE_HISTORY_PAGE_SIZE = 25;
export const roleHistoryQuery = (roleId: string) =>
  infiniteQueryOptions({
    queryKey: ['rbac', 'roles', roleId, 'history'],
    queryFn: ({ pageParam }) =>
      call(
        api.GET('/admin/v1/roles/{role_id}/history', {
          params: {
            path: { role_id: roleId },
            query: { limit: ROLE_HISTORY_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    initialPageParam: '',
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    retry: false,
  });

export const matrixQuery = queryOptions({
  queryKey: ['rbac', 'matrix'],
  queryFn: () => call(api.GET('/admin/v1/matrix')),
  retry: false,
});

export type GrantStatus = 'live' | 'expired' | 'revoked';
export const GRANTS_PAGE_SIZE = 50;
export const grantsQuery = (filter: {
  role_id?: string;
  admin_id?: string;
  status?: GrantStatus;
  cursor?: string;
}) =>
  queryOptions({
    queryKey: ['rbac', 'grants', filter],
    queryFn: () =>
      call(
        api.GET('/admin/v1/grants', {
          params: { query: { limit: GRANTS_PAGE_SIZE, ...filter } },
        }),
      ),
    retry: false,
  });

/** Whether the signed-in admin holds a permission now. */
export const useHolds = () => {
  const me = useQuery(meQuery).data;
  return {
    me,
    holds: (key: string) => me?.permissions.some((item) => item.key === key) ?? false,
  };
};

/** Names of admins by id, read when the admin may list admins; empty otherwise. */
export const useAdminNames = () => {
  const { me, holds } = useHolds();
  const allowed = holds('admins.read');
  const query = useQuery({
    queryKey: ['rbac', 'admin-names'],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/admins', {
            params: { query: { limit: 100, sort: 'display_name:asc', cursor } },
          }),
        ),
      ),
    enabled: allowed,
    retry: false,
    staleTime: 60_000,
  });
  const names = new Map<string, string>();
  if (me) names.set(me.admin.id, me.admin.display_name);
  for (const admin of query.data ?? []) names.set(admin.id, admin.display_name);
  return { names, admins: query.data ?? [], allowed };
};

/**
 * City names for scope values, read when the admin may read the markets (`config.markets`).
 * Countries show their ISO code: the markets list gives only a catalogue key with no text yet.
 */
export const useCityNames = (needed: boolean) => {
  const { holds } = useHolds();
  const cities = useQuery({
    queryKey: ['rbac', 'cities'],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/config/markets/cities', { params: { query: { limit: 100, cursor } } }),
        ),
      ),
    enabled: needed && holds('config.markets'),
    retry: false,
    staleTime: 300_000,
  });
  return {
    names: new Map((cities.data ?? []).map((item) => [String(item.id), item.name] as const)),
    cities: cities.data ?? [],
    allowed: holds('config.markets'),
  };
};

/**
 * Requests under `roles.manage`, newest first: everyone's with `approvals.read`, else the
 * admin's own. The role pages match them to a role by `target_id`.
 */
export const useRoleRequests = () => {
  const { holds, me } = useHolds();
  const tab = holds('approvals.read') ? 'all' : 'mine';
  const query = useQuery({
    queryKey: ['rbac', 'requests', tab],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/approvals', {
            params: { query: { tab, permission_key: 'roles.manage', limit: 100, cursor } },
          }),
        ),
      ),
    enabled: me !== undefined,
    retry: false,
  });
  return { requests: query.data ?? [], onlyMine: tab === 'mine' };
};
