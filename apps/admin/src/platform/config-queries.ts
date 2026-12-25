import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, needsStepUp, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import type { AppVersionBody, Platform } from '../lib/app-versions';
import type { MaintenanceBody } from '../lib/maintenance';
import { t } from '../lib/i18n';
import { createActionKey, type ActionKey } from '../lib/idempotency';
import { call, problemOf } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import { putBody, type RemoteKey } from '../lib/remote-config';

// The A31c/d reads and writes (MOD-02-ADM-01b). Remote config: the list is paged by the API's
// cursor; a change is a request a second admin approves (202), under the
// row's own permission (rule 6). App versions: rows are append-only and saved at once (201),
// behind "Confirm it's you" (the Technical Reference's step-up for `config.app_versions`).

/** Where remote-config changes are filed in approvals and the audit log (`config-executors.ts`). */
export const REMOTE_TARGET = 'remote_config';

/** The remote key that holds how long a recommended update can be put off (GAP-MOD02-51). */
export const SNOOZE_KEY = 'app.recommended_update_snooze_days';

/** The span first asked of the audit log for a key's history: the API's own ceiling. */
const HISTORY_DAYS = 366;

/** One page of keys, A to Z, at the API's own page size (the board's "Showing 1–14"). */
export const remoteKeysQuery = (cursor?: string) =>
  queryOptions({
    queryKey: ['remote', 'list', cursor ?? ''],
    queryFn: () =>
      call(api.GET('/admin/v1/config/remote', { params: { query: cursor ? { cursor } : {} } })),
    retry: false,
  });

/** A key and its `ETag` (its version), which a change sends back as `If-Match`. */
export interface RemoteRead {
  row: RemoteKey;
  etag: string;
}

const readKey = async (key: string): Promise<RemoteRead> => {
  const pending = api.GET('/admin/v1/config/remote/{key}', { params: { path: { key } } });
  const row = await call(pending);
  const { response } = await pending;
  return { row, etag: response.headers.get('etag') ?? '' };
};

export const remoteKeyQuery = (key: string) =>
  queryOptions({ queryKey: ['remote', 'one', key], queryFn: () => readKey(key), retry: false });

/**
 * A key's changes from the audit log, newest first: only for an admin who may read the log
 * (GAP-MOD02-54). The values are in each entry, which the page links to.
 */
export const useRemoteHistory = (key: string) => {
  const { holds } = useHolds();
  const allowed = holds('audit.read');
  const query = useQuery({
    queryKey: ['remote', 'history', key],
    queryFn: async () => {
      // The widest span is admin-managed (`admin.audit_query_max_days`): ask for a year, and
      // when refused, for the limit the refusal names.
      const read = (days: number) => {
        const to = new Date(Date.now() + 60_000);
        const from = new Date(to.getTime() - days * 86_400_000);
        return call(
          api.GET('/admin/v1/audit', {
            params: {
              query: {
                limit: 25,
                target_type: REMOTE_TARGET,
                target_id: key,
                from: from.toISOString(),
                to: to.toISOString(),
              },
            },
          }),
        );
      };
      try {
        return await read(HISTORY_DAYS);
      } catch (failure) {
        const limit = problemOf(failure).limit;
        if (problemOf(failure).reason === 'validation' && typeof limit === 'number' && limit > 0) {
          return read(limit);
        }
        throw failure;
      }
    },
    enabled: allowed,
    retry: false,
  });
  return { allowed, query };
};

/** Remote-config requests still waiting: all with `approvals.read`, else the admin's own. */
export const useRemoteRequests = () => {
  const { holds, me } = useHolds();
  const tab = holds('approvals.read') ? 'all' : 'mine';
  const query = useQuery({
    queryKey: ['remote', 'requests', tab],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/approvals', {
            params: {
              query: { tab, target_type: REMOTE_TARGET, status: 'pending', limit: 100, cursor },
            },
          }),
        ),
      ),
    enabled: me !== undefined,
    retry: false,
  });
  const requests = query.data ?? [];
  return {
    requests,
    onlyMine: tab === 'mine',
    pendingFor: (key: string) => requests.filter((request) => request.target_id === key),
  };
};

export interface RemoteWrite {
  key: string;
  etag: string;
  value: unknown;
  reason: string;
}

/** One idempotency key per remote key, kept while a try got no answer. */
export const createKeyedActions = (newKey: () => ActionKey = () => createActionKey()) => {
  const keys = new Map<string, ActionKey>();
  return (slot: string): ActionKey => {
    const key = keys.get(slot) ?? newKey();
    keys.set(slot, key);
    return key;
  };
};

export const useRemoteWrite = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (write: RemoteWrite): Promise<SentRequest> =>
      stepUp.run(
        () =>
          keyFor(write.key).run(write, (header) =>
            call(
              api.PUT('/admin/v1/config/remote/{key}', {
                params: {
                  path: { key: write.key },
                  // A change made since the key was read is refused (412), not overwritten.
                  header: { ...header, 'if-match': write.etag },
                },
                body: putBody(write.value, write.reason),
              }),
            ),
          ),
        t('admin.step_up.action_change_remote'),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['remote'] }),
  });
};

export const appVersionsQuery = queryOptions({
  queryKey: ['versions', 'list'],
  queryFn: () =>
    collectPages((cursor) =>
      call(api.GET('/admin/v1/config/app-versions', { params: { query: { limit: 100, cursor } } })),
    ),
  retry: false,
});

export const versionPreviewQuery = (query: {
  platform: Platform;
  min_supported: string;
  latest: string;
}) =>
  queryOptions({
    queryKey: ['versions', 'preview', query],
    queryFn: () => call(api.GET('/admin/v1/config/app-versions/preview', { params: { query } })),
    retry: false,
  });

/**
 * How many days a recommended update can be put off (GAP-MOD02-51), when the admin may read
 * remote config; undefined otherwise, and "What members see" leaves the length out. `gated`: the
 * read was refused for want of a fresh check (P-1015), so the page offers "Confirm it's you"
 * rather than leaving the length out without a word.
 */
export const useSnoozeDays = () => {
  const { holds } = useHolds();
  const query = useQuery({
    ...remoteKeyQuery(SNOOZE_KEY),
    enabled: holds('config.remote'),
  });
  const value = query.data?.row.value;
  return {
    days: typeof value === 'number' ? value : undefined,
    gated: query.isError && needsStepUp(query.error),
    retry: () => void query.refetch(),
  };
};

export const useVersionCreate = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (body: AppVersionBody) =>
      stepUp.run(
        () =>
          keyFor(body.platform).run(body, (header) =>
            call(api.POST('/admin/v1/config/app-versions', { params: { header }, body })),
          ),
        t('admin.step_up.action_save_version'),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['versions'] }),
  });
};

/** Where maintenance requests are filed in approvals (`config-executors.ts`). */
export const MAINTENANCE_TARGET = 'maintenance_windows';

/** One page of windows, latest start first, at the API's own page size. */
export const maintenanceQuery = (cursor?: string) =>
  queryOptions({
    queryKey: ['maintenance', 'list', cursor ?? ''],
    queryFn: () =>
      call(
        api.GET('/admin/v1/config/maintenance', { params: { query: cursor ? { cursor } : {} } }),
      ),
    retry: false,
  });

/**
 * The live window for the console header (GAP-MOD02-57): only for an admin who may read
 * maintenance; read again every minute so the banner comes and goes with the window. P-1015: it
 * reads `GET /config/maintenance/live`, which needs the session only, so the banner holds when
 * the fresh check of `config.maintenance` has lapsed (a background read never asks for one).
 */
export const useLiveMaintenance = () => {
  const { holds, me } = useHolds();
  return useQuery({
    queryKey: ['maintenance', 'live'],
    queryFn: () => call(api.GET('/admin/v1/config/maintenance/live')),
    enabled: me !== undefined && holds('config.maintenance'),
    refetchInterval: 60_000,
    retry: false,
  });
};

/** Maintenance requests still waiting: all with `approvals.read`, else the admin's own. */
export const useMaintenanceRequests = () => {
  const { holds, me } = useHolds();
  const tab = holds('approvals.read') ? 'all' : 'mine';
  const query = useQuery({
    queryKey: ['maintenance', 'requests', tab],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/approvals', {
            params: {
              query: {
                tab,
                target_type: MAINTENANCE_TARGET,
                status: 'pending',
                limit: 100,
                cursor,
              },
            },
          }),
        ),
      ),
    enabled: me !== undefined,
    retry: false,
  });
  return { requests: query.data ?? [], onlyMine: tab === 'mine' };
};

/**
 * The banner text's catalogue rows (GAP-MOD02-56): only with `i18n.manage`; `allowed` is false
 * otherwise and the form shows the key alone.
 */
export const useBannerRows = (key: string) => {
  const { holds } = useHolds();
  const allowed = holds('i18n.manage');
  const query = useQuery({
    queryKey: ['maintenance', 'banner', key],
    queryFn: () => call(api.GET('/admin/v1/i18n', { params: { query: { key, limit: 25 } } })),
    enabled: allowed && /^[a-z0-9_.]{2,120}$/.test(key),
    retry: false,
  });
  return { allowed, query };
};

export const useMaintenanceCreate = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (body: MaintenanceBody): Promise<SentRequest> =>
      stepUp.run(
        () =>
          keyFor('create').run(body, (header) =>
            call(api.POST('/admin/v1/config/maintenance', { params: { header }, body })),
          ),
        t('admin.step_up.action_schedule_maintenance'),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['maintenance'] }),
  });
};

/** Ends a window now: no approval (TRX-028), a reason, and "Confirm it's you" when asked. */
export const useMaintenanceEnd = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      stepUp.run(
        () =>
          keyFor(id).run({ reason }, (header) =>
            call(
              api.POST('/admin/v1/config/maintenance/{id}/cancel', {
                params: { path: { id }, header },
                body: { reason: reason.trim() },
              }),
            ),
          ),
        t('admin.step_up.action_end_maintenance'),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['maintenance'] }),
  });
};

export { isStepUpCancelled };
